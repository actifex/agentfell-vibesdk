import { BaseController } from '../baseController';
import * as schema from '../../../database/schema';
import { eq } from 'drizzle-orm';
import { generateId } from '../../../utils/idGenerator';
import { createDatabaseService } from '../../../database/database';
import { createLogger } from '../../../logger';
import type { RouteContext } from '../types/route-context';

const logger = createLogger('InternalController');

interface ProvisionUserBody {
    id: string;
    email: string;
    displayName: string;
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
}
