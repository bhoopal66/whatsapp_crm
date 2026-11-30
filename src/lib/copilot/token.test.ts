import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  COPILOT_AUDIENCE,
  COPILOT_TOKEN_TTL_S,
  openSession,
  sealSession,
  signCopilotToken,
} from './token';

const SECRET = 's'.repeat(40);
const WS = '22222222-2222-4222-8222-222222222222';
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';

describe('signCopilotToken', () => {
  it('signs the claims the agent checks (HS256)', () => {
    const now = Date.UTC(2026, 10, 29, 10, 0, 0);
    const token = signCopilotToken({
      secret: SECRET,
      issuer: 'https://crm.example.com',
      workspaceId: WS,
      userId: USER,
      role: 'admin',
      now,
      jti: 'j1',
    });
    const [h, p, s] = token.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    expect(claims).toEqual({
      iss: 'https://crm.example.com',
      aud: COPILOT_AUDIENCE,
      sub: `${WS}:${USER}`,
      role: 'admin',
      iat: now / 1000,
      exp: now / 1000 + COPILOT_TOKEN_TTL_S,
      jti: 'j1',
    });
    const expected = createHmac('sha256', SECRET)
      .update(`${h}.${p}`)
      .digest('base64url');
    expect(s).toBe(expected);
  });
});

describe('session seals', () => {
  const me = { workspaceId: WS, userId: USER };

  it('opens a handle sealed for the same person', () => {
    const handle = sealSession(SECRET, me, 'wrun_01ABC');
    expect(openSession(SECRET, me, handle)).toBe('wrun_01ABC');
  });

  it("refuses another person's, another workspace's or a forged handle", () => {
    const handle = sealSession(SECRET, me, 'wrun_01ABC');
    expect(openSession(SECRET, { ...me, userId: OTHER }, handle)).toBeNull();
    expect(
      openSession(SECRET, { ...me, workspaceId: OTHER }, handle)
    ).toBeNull();
    expect(openSession('t'.repeat(40), me, handle)).toBeNull();
    expect(openSession(SECRET, me, 'wrun_01ABC')).toBeNull();
    expect(
      openSession(SECRET, me, `wrun_OTHER.${handle.split('.')[1]}`)
    ).toBeNull();
    expect(openSession(SECRET, me, '../x.abc')).toBeNull();
    expect(openSession(SECRET, me, 42)).toBeNull();
  });
});
