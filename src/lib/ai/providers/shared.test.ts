/** providerHttpError keeps the provider's own status, which the HR agents' one retry (`lib/hr/agents/model.ts`) reads. */
import { describe, expect, it } from 'vitest';
import { isTransientModelError } from '@/lib/hr/agents/model';
import { providerHttpError } from './shared';

const res = (status: number) =>
  new Response(JSON.stringify({ error: { message: 'x' } }), { status });

describe('providerHttpError', () => {
  it('keeps the upstream status; only 429 and 5xx are transient', async () => {
    for (const [status, transient] of [
      [429, true],
      [500, true],
      [503, true],
      [400, false],
      [401, false],
      [404, false],
    ] as const) {
      const err = await providerHttpError('Anthropic', res(status));
      expect(err.upstreamStatus).toBe(status);
      expect(isTransientModelError(err), String(status)).toBe(transient);
    }
  });

  it('is worded for the person who asked, with no status', async () => {
    for (const status of [400, 404, 500, 503]) {
      const { message } = await providerHttpError('OpenAI', res(status));
      expect(message).not.toMatch(/\d/);
      expect(message.includes('Try again')).toBe(status >= 500);
    }
  });

  // DeepSeek's "Insufficient Balance": only a provider that says so maps
  // 402 to the account's quota; OpenAI's and Anthropic's retry rules
  // (`retriesOnAccountModel`, `isTransientModelError`) stay as they were.
  it('maps 402 to rate_limited only for a provider that opts in', async () => {
    for (const name of ['OpenAI', 'Anthropic']) {
      const err = await providerHttpError(name, res(402));
      expect(err).toMatchObject({
        code: 'provider_error',
        message: `${name} did not accept the request.`,
        upstreamStatus: 402,
      });
      expect(isTransientModelError(err)).toBe(false);
    }
    const ds = await providerHttpError('DeepSeek', res(402), {
      noBalanceOn402: true,
    });
    expect(ds).toMatchObject({
      code: 'rate_limited',
      message: 'DeepSeek account has no balance left',
    });
  });
});
