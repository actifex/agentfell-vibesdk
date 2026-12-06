import { BaseController } from '../baseController';
import * as schema from '../../../database/schema';
import { eq } from 'drizzle-orm';
import { generateId } from '../../../utils/idGenerator';
import { createDatabaseService } from '../../../database/database';
import { AppService, ModelConfigService } from '../../../database';
import type { AppWithFavoriteStatus } from '../../../database/types';
import { createLogger } from '../../../logger';
import { getAgentStub, getTemplateForQuery } from '../../../agents';
import { getBehaviorTypeForProject } from '../../../agents/core/features';
import { ModelConfig } from '../../../agents/inferutils/config.types';
import { getPreviewDomain } from 'worker/utils/urls';
import { getTemplateImportantFiles } from 'worker/services/sandbox/utils';
import { getUserGateway } from '../../../services/rate-limit/usageChecker';
import { readTokenCookie } from '../../../utils/oauthCookie';
import type { RouteContext } from '../../types/route-context';
import type { AuthUser } from '../../../types/auth-types';

const logger = createLogger('InternalController');

interface ProvisionUserBody {
    id: string;
    email: string;
    displayName: string;
}

interface CreateAppBody {
    userId: string;
    query: string;
}

export class InternalController extends BaseController {
    /**
     * POST /api/internal/provision-user
     * Creates a platform-managed vibesdk user. Requires X-Internal-Secret header.
     * Idempotent — returns existing userId if the user already exists.
     */
    static async provisionUser(request: Request, env: Env, _ctx: ExecutionContext, _routeContext: RouteContext): Promise<Response> {
        const secret = request.headers.get('X-Internal-Secret');
        const expectedSecret = env.VIBESDK_INTERNAL_SECRET;

        if (!expectedSecret || secret !== expectedSecret) {
            return Response.json({ error: 'Forbidden' }, { status: 403 });
        }

        let body: ProvisionUserBody;
        try {
            body = await request.json() as ProvisionUserBody;
        } catch {
            return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
        }

        const { id, email, displayName } = body;
        if (!id || !email || !displayName) {
            return Response.json({ error: 'id, email, and displayName are required' }, { status: 400 });
        }

        const db = createDatabaseService(env);

        // Check if already exists by ID (idempotent).
        const existing = await db.db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(eq(schema.users.id, id))
            .get();

        if (existing) {
            return Response.json({ userId: existing.id }, { status: 200 });
        }

        // Also check for email collision (can happen if a prior provision used wrong ID).
        const byEmail = await db.db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(eq(schema.users.email, email))
            .get();

        if (byEmail) {
            // Update the existing row to use the correct ID and return 200.
            await db.db
                .update(schema.users)
                .set({ id, providerId: id, updatedAt: new Date() })
                .where(eq(schema.users.email, email));
            logger.info('Platform SSO user ID corrected', { oldId: byEmail.id, newId: id });
            return Response.json({ userId: id }, { status: 200 });
        }

        const now = new Date();
        await db.db.insert(schema.users).values({
            id,
            email,
            displayName,
            emailVerified: true,
            provider: 'platform-sso',
            providerId: id,
            isActive: true,
            isSuspended: false,
            createdAt: now,
            updatedAt: now,
        });

        logger.info('Platform SSO user provisioned', { userId: id });
        return Response.json({ userId: id }, { status: 201 });
    }

    /**
     * GET /api/internal/user-apps?userId=<id>
     * Returns the list of apps for a platform-managed user.
     * Requires X-Internal-Secret header.
     */
    static async getUserApps(request: Request, env: Env, _ctx: ExecutionContext, routeContext: RouteContext): Promise<Response> {
        const secret = request.headers.get('X-Internal-Secret');
        const expectedSecret = env.VIBESDK_INTERNAL_SECRET;

        if (!expectedSecret || secret !== expectedSecret) {
            return Response.json({ error: 'Forbidden' }, { status: 403 });
        }

        const userId = routeContext.queryParams.get('userId');
        if (!userId) {
            return Response.json({ error: 'userId query parameter is required' }, { status: 400 });
        }

        const appService = new AppService(env);
        const apps: AppWithFavoriteStatus[] = [];
        const pageSize = 100;
        for (let offset = 0; ; offset += pageSize) {
            const page = await appService.getUserAppsWithFavorites(userId, { limit: pageSize, offset });
            apps.push(...page);
            if (page.length < pageSize) break;
        }

        return Response.json({
            apps: apps.map(app => ({
                id: app.id,
                title: app.title,
                description: app.description,
                screenshotUrl: app.screenshotUrl,
                status: app.status,
                updatedAt: app.updatedAt,
            })),
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    }

    /**
     * POST /api/internal/create-app
     * Starts an app creation session for a platform-managed user.
     * Requires X-Internal-Secret header. Streams NDJSON response back.
     * Rate limiting is bypassed — the platform orchestrator is a trusted caller.
     */
    static async createApp(request: Request, env: Env, _ctx: ExecutionContext, _routeContext: RouteContext): Promise<Response> {
        const secret = request.headers.get('X-Internal-Secret');
        const expectedSecret = env.VIBESDK_INTERNAL_SECRET;

        if (!expectedSecret || secret !== expectedSecret) {
            return Response.json({ error: 'Forbidden' }, { status: 403 });
        }

        let body: CreateAppBody;
        try {
            body = await request.json() as CreateAppBody;
        } catch {
            return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
        }

        const { userId, query } = body;
        if (!userId || !query?.trim()) {
            return Response.json({ error: 'userId and query are required' }, { status: 400 });
        }

        // Look up the user so we can pass a proper AuthUser to downstream services.
        const db = createDatabaseService(env);
        const userRow = await db.db
            .select({
                id: schema.users.id,
                email: schema.users.email,
                displayName: schema.users.displayName,
            })
            .from(schema.users)
            .where(eq(schema.users.id, userId))
            .get();

        if (!userRow) {
            return Response.json({ error: 'User not found' }, { status: 404 });
        }

        const user: AuthUser = {
            id: userRow.id,
            email: userRow.email,
            displayName: userRow.displayName ?? undefined,
        };

        const url = new URL(request.url);
        const hostname = url.hostname === 'localhost'
            ? `localhost:${url.port}`
            : getPreviewDomain(env);

        const { readable, writable } = new TransformStream({
            transform(chunk, controller) {
                if (chunk === 'terminate') {
                    controller.terminate();
                } else {
                    const encoded = new TextEncoder().encode(JSON.stringify(chunk) + '\n');
                    controller.enqueue(encoded);
                }
            },
        });
        const writer = writable.getWriter();

        const agentId = generateId();
        const behaviorType = getBehaviorTypeForProject('app');
        const projectType = 'app';

        const modelConfigService = new ModelConfigService(env);
        const userConfigsRecord = await modelConfigService.getUserModelConfigs(user.id);

        const userModelConfigs: Record<string, ModelConfig> = {};
        for (const [actionKey, mergedConfig] of Object.entries(userConfigsRecord)) {
            if (mergedConfig.isUserOverride) {
                const { isUserOverride, userConfigId, ...modelConfig } = mergedConfig;
                userModelConfigs[actionKey] = modelConfig;
            }
        }

        // No BYOK for internal calls — trusted internal origin has no user token cookie.
        const userToken = readTokenCookie(request, env);
        const userGateway = userToken ? await getUserGateway(env, user.id) : null;

        const inferenceContext = {
            metadata: {
                agentId,
                userId: user.id,
                shouldUseUserKey: false,
                userApiToken: userToken,
                userGateway,
            },
            userModelConfigs,
            runtimeOverrides: {},
            enableRealtimeCodeFix: false,
            enableFastSmartCodeFix: false,
            shouldUseUserKey: false,
            userApiToken: userToken,
            userGateway,
        };

        const websocketUrl = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}/api/agent/${agentId}/ws`;
        const httpStatusUrl = `${url.origin}/api/agent/${agentId}`;

        const isThink = behaviorType === 'think';
        const templateResult = isThink
            ? undefined
            : await getTemplateForQuery(env, inferenceContext, query, projectType, undefined, logger);

        writer.write({
            message: 'Code generation started',
            agentId,
            websocketUrl,
            httpStatusUrl,
            behaviorType,
            projectType,
            template: isThink
                ? { name: 'think', files: [] }
                : {
                    name: templateResult!.templateDetails.name,
                    files: getTemplateImportantFiles(templateResult!.templateDetails),
                },
        });

        const agentInstance = await getAgentStub(env, agentId, { behaviorType, projectType });

        const baseInitArgs = {
            query,
            language: 'typescript' as const,
            frameworks: ['react', 'vite'],
            hostname,
            inferenceContext,
            images: [],
            onBlueprintChunk: (chunk: string) => { writer.write({ chunk }); },
        };

        const initArgs = isThink
            ? baseInitArgs
            : { ...baseInitArgs, templateInfo: { templateDetails: templateResult!.templateDetails, selection: templateResult!.selection } };

        void (async () => {
            try {
                await (agentInstance.initialize(initArgs) as Promise<unknown>);
                logger.info(`Internal agent ${agentId} initialized successfully`);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                logger.error(`Internal agent ${agentId} initialization failed`, error);
                await writer.write({ error: { message } }).catch(() => undefined);
            } finally {
                await writer.write('terminate').catch(() => undefined);
                await writer.close().catch(() => undefined);
            }
        })();

        return new Response(readable, {
            headers: {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate, no-transform',
                'Pragma': 'no-cache',
                'Connection': 'keep-alive',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    }
}
