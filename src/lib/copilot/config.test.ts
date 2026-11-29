import { describe, expect, it } from 'vitest';

import { readCopilotConfig } from './config';

const SECRET = 'x'.repeat(32);
const ok = {
  COPILOT_URL: 'https://copilot.example.com/some/path',
  COPILOT_JWT_SECRET: SECRET,
  NEXT_PUBLIC_SITE_URL: 'https://crm.example.com/',
};

describe('readCopilotConfig', () => {
  it('reads origins and the secret', () => {
    expect(readCopilotConfig(ok)).toEqual({
      agentUrl: 'https://copilot.example.com',
      secret: SECRET,
      issuer: 'https://crm.example.com',
    });
  });

  it('allows plain http only on loopback', () => {
    expect(
      readCopilotConfig({ ...ok, COPILOT_URL: 'http://localhost:2000' })
        ?.agentUrl
    ).toBe('http://localhost:2000');
    expect(
      readCopilotConfig({ ...ok, COPILOT_URL: 'http://copilot.internal' })
    ).toBeNull();
  });

  it('is off when anything is missing or weak', () => {
    expect(readCopilotConfig({})).toBeNull();
    expect(readCopilotConfig({ ...ok, COPILOT_URL: '' })).toBeNull();
    expect(
      readCopilotConfig({ ...ok, NEXT_PUBLIC_SITE_URL: 'nope' })
    ).toBeNull();
    expect(
      readCopilotConfig({ ...ok, COPILOT_JWT_SECRET: 'short' })
    ).toBeNull();
  });
});
