import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { getSecureHeadersConfig } from './security';

const env = {
    ENVIRONMENT: 'production',
    CUSTOM_DOMAIN: 'websites.example.com',
    CUSTOM_PREVIEW_DOMAIN: 'preview.example.com',
} as unknown as Env;

describe('screenshot cross-origin resource policy', () => {
    it('allows signed screenshot resources to be embedded on the platform', async () => {
        const app = new Hono();
        app.use('*', (c, next) => secureHeaders(getSecureHeadersConfig(env, c.req.path))(c, next));
        app.get('/api/screenshots/:id/:file', c => c.body(new Uint8Array([137, 80, 78, 71]), 200, { 'Content-Type': 'image/png' }));
        const response = await app.request('/api/screenshots/app-1/latest.png?token=app-scoped-token');
        expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin');
        expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
        expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    });

    it.each(['/api/apps', '/api/internal/user-apps', '/chat/app-1', '/api/screenshots-evil/app-1/latest.png', '/api/screenshots/app-1/extra/latest.png'])(
        'keeps same-origin protection for %s',
        pathname => {
            expect(getSecureHeadersConfig(env, pathname).crossOriginResourcePolicy).toBe('same-origin');
        },
    );

    it('preserves the restrictive default for callers without a pathname', () => {
        expect(getSecureHeadersConfig(env).crossOriginResourcePolicy).toBe('same-origin');
    });
});
