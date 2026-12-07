import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AuthController } from './controller';
import type { RouteContext } from '../../types/route-context';

const { mockGetOAuthAuthorizationUrl, mockHandleOAuthCallback, mockGetPendingLinkUserId, mockProvisionFromToken, mockGetUserForAuth, mockCreateSession } =
	vi.hoisted(() => ({
		mockGetOAuthAuthorizationUrl: vi.fn(),
		mockHandleOAuthCallback: vi.fn(),
		mockGetPendingLinkUserId: vi.fn(),
		mockProvisionFromToken: vi.fn(),
		mockGetUserForAuth: vi.fn(),
		mockCreateSession: vi.fn(),
	}));

vi.mock('../../../database/services/AuthService', () => ({
	AuthService: vi.fn().mockImplementation(() => ({
		getOAuthAuthorizationUrl: mockGetOAuthAuthorizationUrl,
		handleOAuthCallback: mockHandleOAuthCallback,
		getPendingLinkUserId: mockGetPendingLinkUserId,
		getUserForAuth: mockGetUserForAuth,
	})),
}));

vi.mock('../../../database/services/SessionService', () => ({
	SessionService: class {
		static config = { sessionTTL: 3600 };
		createSession = mockCreateSession;
	},
}));

vi.mock('../../../services/cloudflare/CloudflareProvisioningService', () => ({
	CloudflareProvisioningService: vi.fn().mockImplementation(() => ({
		provisionFromToken: mockProvisionFromToken,
	})),
}));

const BASE_URL = 'https://app.local';

const testEnv = {
	ENVIRONMENT: 'dev',
	ENABLE_CLOUDFLARE_LIMITS: 'true',
	CF_OAUTH_ENCRYPTION_KEY: 'test-oauth-encryption-key-0123456789abcdef',
	CLOUDFLARE_OAUTH_CLIENT_ID: 'cf-client-id',
	CLOUDFLARE_OAUTH_CLIENT_SECRET: 'cf-client-secret',
	JWT_SECRET: 'Test-Secret-1234567890-abcdefghijklmnop-!@#$',
} as unknown as Env;

function makeContext(overrides: Partial<RouteContext> = {}): RouteContext {
	return {
		user: { id: 'user-1', email: 'user@example.com' },
		sessionId: 'session-1',
		config: {},
		pathParams: {},
		queryParams: new URLSearchParams(),
		...overrides,
	} as unknown as RouteContext;
}

describe('AuthController.handlePlatformSso', () => {
	const request = new Request(`${BASE_URL}/api/auth/sso`, {
		headers: { Cookie: 'access_token=previous-org-session' },
	});
	const ssoEnv = { ...testEnv, VIBESDK_SSO_SECRET: 'test-sso-secret' } as Env;

	it.each([
		['missing', ''],
		['malformed', 'not-a-token'],
		['expired', `org_shared:${Date.now() - 1000}:signature`],
		['invalid signature', `org_shared:${Date.now() + 60_000}:AAAA`],
		['invalid base64', `org_shared:${Date.now() + 60_000}:%%%`],
	])('rejects a %s token instead of continuing with an existing session', async (_label, token) => {
		const queryParams = new URLSearchParams({ _sso_token: token, _next: '/chat/app-1' });
		const response = await AuthController.handlePlatformSso(
			request, ssoEnv, {} as ExecutionContext, makeContext({ queryParams }),
		);
		expect(response.status).toBe(401);
		expect(response.headers.get('Location')).toBeNull();
	});

	it('fails closed when platform SSO is not configured', async () => {
		const response = await AuthController.handlePlatformSso(
			request, testEnv, {} as ExecutionContext,
			makeContext({ queryParams: new URLSearchParams({ _sso_token: 'token' }) }),
		);
		expect(response.status).toBe(503);
		expect(response.headers.get('Location')).toBeNull();
	});

	it('creates a session for the account in a valid token', async () => {
		const payload = `org_shared:${Date.now() + 60_000}`;
		const key = await crypto.subtle.importKey(
			'raw', new TextEncoder().encode(ssoEnv.VIBESDK_SSO_SECRET),
			{ name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
		);
		const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
		const sig = btoa(String.fromCharCode(...new Uint8Array(signature)))
			.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
		mockGetUserForAuth.mockResolvedValue({ id: 'org_shared' });
		mockCreateSession.mockResolvedValue({ accessToken: 'new-session' });
		const response = await AuthController.handlePlatformSso(
			request, ssoEnv, {} as ExecutionContext,
			makeContext({ queryParams: new URLSearchParams({ _sso_token: `${payload}:${sig}`, _next: '/chat/app-1' }) }),
		);
		expect(response.status).toBe(302);
		expect(response.headers.get('Location')).toBe(`${BASE_URL}/chat/app-1`);
		expect(mockCreateSession).toHaveBeenCalledWith('org_shared', request);
		expect(response.headers.get('Set-Cookie')).toContain('new-session');
	});
});

describe('AuthController.initiateOAuth failure', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('returns a structured error response', async () => {
		mockGetOAuthAuthorizationUrl.mockRejectedValue(new Error('provider misconfigured'));

		const response = await AuthController.initiateOAuth(
			new Request(`${BASE_URL}/api/auth/oauth/cloudflare`),
			testEnv,
			{} as ExecutionContext,
			makeContext({ pathParams: { provider: 'cloudflare' } }),
		);

		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({
			success: false,
			message: 'An error occurred',
		});
	});
});

describe('AuthController.initiateProviderLink failure', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('returns a structured error response', async () => {
		mockGetOAuthAuthorizationUrl.mockRejectedValue(new Error('provider misconfigured'));

		const response = await AuthController.initiateProviderLink(
			new Request(`${BASE_URL}/api/auth/link/cloudflare`),
			testEnv,
			{} as ExecutionContext,
			makeContext({ pathParams: { provider: 'cloudflare' } }),
		);

		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({
			success: false,
			message: 'An error occurred',
		});
	});
});

describe('AuthController.handleOAuthCallback Cloudflare auto-connect failure', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockGetPendingLinkUserId.mockResolvedValue(null);
		mockHandleOAuthCallback.mockResolvedValue({
			user: { id: 'user-1', email: 'user@example.com' },
			accessToken: 'session-jwt',
			redirectUrl: null,
			oauthTokens: { accessToken: 'cf-access-token', tokenType: 'Bearer', expiresIn: 3600 },
		});
	});

	it('preserves the login redirect and auth cookies', async () => {
		mockProvisionFromToken.mockRejectedValue(new Error('Cloudflare API down'));

		const response = await AuthController.handleOAuthCallback(
			new Request(`${BASE_URL}/api/auth/callback/cloudflare?code=abc&state=xyz`),
			testEnv,
			{} as ExecutionContext,
			makeContext({
				sessionId: null,
				pathParams: { provider: 'cloudflare' },
				queryParams: new URLSearchParams({ code: 'abc', state: 'xyz' }),
			}),
		);

		expect(response.status).toBe(302);
		const location = new URL(response.headers.get('Location')!);
		expect(location.searchParams.get('gateway')).toBeNull();
		// Identity login must still succeed: auth cookie + nonce cleanup are set.
		const setCookie = response.headers.get('Set-Cookie') ?? '';
		expect(setCookie.length).toBeGreaterThan(0);
	});

	it('does not flag the redirect when auto-connect succeeds', async () => {
		mockProvisionFromToken.mockResolvedValue({ accountCount: 1, hasActiveGateway: true });

		const response = await AuthController.handleOAuthCallback(
			new Request(`${BASE_URL}/api/auth/callback/cloudflare?code=abc&state=xyz`),
			testEnv,
			{} as ExecutionContext,
			makeContext({
				sessionId: null,
				pathParams: { provider: 'cloudflare' },
				queryParams: new URLSearchParams({ code: 'abc', state: 'xyz' }),
			}),
		);

		expect(response.status).toBe(302);
		const location = new URL(response.headers.get('Location')!);
		expect(location.searchParams.get('gateway')).toBeNull();
	});
});
