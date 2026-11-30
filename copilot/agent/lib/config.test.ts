import assert from 'node:assert/strict';
import { test } from 'node:test';

import { captureEnabled, parsePrincipal, taamulBaseUrl } from './config.ts';
import { READ_OPERATIONS, TAAMUL_READ_SPEC } from './taamul-spec.ts';

const WS = '0b5c2a7e-1d2f-4c3b-9a8e-7f6d5c4b3a21';
const USER = '11111111-1111-4111-8111-111111111111';

test('capture stays off unless switched on', () => {
  assert.equal(captureEnabled({}), false);
  assert.equal(captureEnabled({ COPILOT_MEMORY_CAPTURE: 'false' }), false);
  assert.equal(captureEnabled({ COPILOT_MEMORY_CAPTURE: ' TRUE ' }), true);
});

test('the CRM must be https (loopback http only)', () => {
  assert.equal(
    taamulBaseUrl({ TAAMUL_BASE_URL: 'https://crm.example.com/' }),
    'https://crm.example.com'
  );
  assert.equal(
    taamulBaseUrl({ TAAMUL_BASE_URL: 'http://localhost:3000' }),
    'http://localhost:3000'
  );
  assert.throws(() =>
    taamulBaseUrl({ TAAMUL_BASE_URL: 'http://crm.example.com' })
  );
  assert.throws(() => taamulBaseUrl({}));
});

test('the principal is "<workspace>:<user>", both uuids', () => {
  // eve names a JWT principal "<iss>:<sub>".
  const ISS = 'https://crm.example.com';
  assert.deepEqual(parsePrincipal(`${ISS}:${WS}:${USER}`, ISS), {
    workspaceId: WS,
    userId: USER,
  });
  for (const bad of [
    `${WS}:${USER}`,
    `https://evil.example.com:${WS}:${USER}`,
    `${ISS}:${USER}`,
    `${ISS}:${WS}:x`,
    `${ISS}:${WS}:${USER}:extra`,
    7,
    null,
  ])
    assert.equal(parsePrincipal(bad, ISS), null);
});

test('the connection is read-only: every allowed operation is a GET', () => {
  const ops = Object.values(TAAMUL_READ_SPEC.paths).flatMap((p) =>
    Object.entries(p).map(([method, op]) => ({
      method,
      id: (op as { operationId: string }).operationId,
    }))
  );
  assert.ok(ops.every((o) => o.method === 'get'));
  assert.deepEqual(ops.map((o) => o.id).sort(), [...READ_OPERATIONS].sort());
});
