import { describe, expect, it } from 'vitest';

import { providerHttpError, toNetworkError } from './shared';

describe('what the provider says about the account', () => {
  it('is for the admin who sets it up, not for everyone who meets the error', async () => {
    const err = await providerHttpError(
      'OpenAI',
      new Response(
        JSON.stringify({
          error: { message: 'Incorrect API key provided: sk-ab**cd (org-x)' },
        }),
        { status: 401 }
      )
    );
    expect(err.message).toBe('OpenAI rejected the API key');
    expect(err.adminMessage).toContain('org-x');
    expect(err.code).toBe('invalid_key');
  });

  it('a failed fetch never quotes its own text', () => {
    const err = toNetworkError(
      new TypeError('Headers.append: "Bearer sk-secret" is an invalid value')
    );
    expect(err.message + err.adminMessage).not.toContain('sk-secret');
    const refused = toNetworkError(
      Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED' },
      })
    );
    expect(refused.adminMessage).toContain('ECONNREFUSED');
  });
});
