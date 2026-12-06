import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InternalController } from './controller';
import type { RouteContext } from '../../types/route-context';

const mocks = vi.hoisted(() => ({ getUserApps: vi.fn() }));

vi.mock('../../../database', () => ({
    AppService: vi.fn().mockImplementation(() => ({
        getUserAppsWithFavorites: mocks.getUserApps,
    })),
    ModelConfigService: vi.fn(),
}));
vi.mock('../../../agents', () => ({
    getAgentStub: vi.fn(),
    getTemplateForQuery: vi.fn(),
}));

const env = { VIBESDK_INTERNAL_SECRET: 'test-secret' } as unknown as Env;
const ctx = {} as ExecutionContext;
const context = (query: string) => ({ queryParams: new URLSearchParams(query) }) as RouteContext;
const request = (secret = 'test-secret') => new Request('https://builder.example/api/internal/user-apps', {
    headers: { 'X-Internal-Secret': secret },
});

describe('internal website cards', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getUserApps.mockReset();
    });

    it('rejects invalid internal credentials before querying websites', async () => {
        const response = await InternalController.getUserApps(request('wrong'), env, ctx, context('userId=org-1'));
        expect(response.status).toBe(403);
        expect(mocks.getUserApps).not.toHaveBeenCalled();
    });

    it('requires the organization user ID', async () => {
        const response = await InternalController.getUserApps(request(), env, ctx, context(''));
        expect(response.status).toBe(400);
        expect(mocks.getUserApps).not.toHaveBeenCalled();
    });

    it('loads all organization websites with their existing signed screenshots', async () => {
        const app = {
            id: 'app-1',
            title: 'Portfolio',
            description: 'Photography',
            screenshotUrl: '/api/screenshots/app-1.png?token=signed',
            status: 'completed',
            updatedAt: '2026-12-06',
        };
        mocks.getUserApps.mockResolvedValueOnce(Array.from({ length: 100 }, () => app))
            .mockResolvedValueOnce([{ ...app, id: 'app-101' }]);
        const response = await InternalController.getUserApps(request(), env, ctx, context('userId=org-1'));
        const body = await response.json() as { apps: unknown[] };
        expect(body.apps).toHaveLength(101);
        expect(body.apps[100]).toEqual({ ...app, id: 'app-101' });
        expect(mocks.getUserApps).toHaveBeenNthCalledWith(2, 'org-1', { limit: 100, offset: 100 });
        expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    });

    it('preserves a missing screenshot so the card can show a fallback', async () => {
        mocks.getUserApps.mockResolvedValueOnce([{ id: 'app-1', title: 'New site', screenshotUrl: null }]);
        const response = await InternalController.getUserApps(request(), env, ctx, context('userId=org-1'));
        expect(await response.json()).toEqual({ apps: [{ id: 'app-1', title: 'New site', screenshotUrl: null }] });
    });
});
