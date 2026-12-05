import { createObjectLogger } from '../../logger';
import { UsageLimitExceededError } from 'shared/types/errors';

export class PlatformCreditService {
    static logger = createObjectLogger(this, 'PlatformCreditService');

    static async getBalance(env: Env, orgId: string): Promise<number | null> {
        if (!env.PLATFORM_API_URL || !env.VIBESDK_INTERNAL_SECRET) return null;

        try {
            const res = await fetch(
                `${env.PLATFORM_API_URL}/api/internal/credits/balance?orgId=${encodeURIComponent(orgId)}`,
                {
                    headers: { 'x-internal-secret': env.VIBESDK_INTERNAL_SECRET },
                    signal: AbortSignal.timeout(5000),
                }
            );
            if (!res.ok) return null;
            const data = await res.json() as { balance: number };
            return data.balance;
        } catch (err) {
            this.logger.error('Failed to fetch platform credit balance', { orgId, err });
            return null;
        }
    }

    static async deduct(env: Env, orgId: string, amount: number, model: string): Promise<void> {
        if (!env.PLATFORM_API_URL || !env.VIBESDK_INTERNAL_SECRET) return;

        // Pre-flight balance check.
        const balance = await this.getBalance(env, orgId);
        if (balance !== null && balance < amount) {
            throw new UsageLimitExceededError(
                `Insufficient AI credits. This request costs ${amount} credits but your organization has ${balance} remaining.`,
                [{ type: 'platform_credits', window: 'balance', current: balance, max: balance, percentUsed: 100 }]
            );
        }

        try {
            const res = await fetch(`${env.PLATFORM_API_URL}/api/internal/credits/deduct`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-internal-secret': env.VIBESDK_INTERNAL_SECRET,
                },
                body: JSON.stringify({ orgId, amount, model, source: 'VIBESDK' }),
                signal: AbortSignal.timeout(5000),
            });
            if (res.status === 402) {
                throw new UsageLimitExceededError(
                    `Insufficient AI credits. This request costs ${amount} credits.`,
                    [{ type: 'platform_credits', window: 'balance', current: 0, max: 0, percentUsed: 100 }]
                );
            }
            if (!res.ok) {
                this.logger.error('Platform credit deduction failed', { orgId, amount, status: res.status });
                // Fail open — do not block the LLM call on deduction errors.
            }
        } catch (err) {
            if (err instanceof UsageLimitExceededError) throw err;
            this.logger.error('Platform credit deduction request failed', { orgId, amount, err });
            // Fail open on network errors.
        }
    }
}
