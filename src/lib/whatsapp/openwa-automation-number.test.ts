import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

// The number for automatic messages (443) beside the company numbers: it
// is never the default, never counted as one and never loaded as one.

vi.mock('./openwa-api', async (original) => ({
  ...(await original<typeof import('./openwa-api')>()),
  createSession: async () => ({ id: 'sess-new', status: 'created' }),
  createScopedKey: async () => ({ id: 'key-1', apiKey: 'scoped' }),
  createWebhook: async () => ({ id: 'wh-1' }),
  startSession: async () => undefined,
}));
vi.mock('./encryption', () => ({
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
}));
vi.mock('./channel-secrets', () => ({
  withChannelSecrets: async (rows: object[]) => rows,
}));

import {
  fakeClient,
  fakeDb,
  type FakeDb,
} from '@/app/api/staff-alerts/test-db';
import { connectOpenWANumber, loadOpenWARow } from './openwa-number';
import { promoteOldestToPrimary } from './personal-numbers';

const automation = {
  id: 'auto-1',
  account_id: 'acc',
  user_id: 'boss',
  provider: 'openwa',
  is_primary: false,
  is_personal: false,
  automation_only: true,
  created_at: '2026-01-01',
};
const company = {
  ...automation,
  id: 'shared-1',
  automation_only: false,
  created_at: '2026-02-01',
};
let state: FakeDb;
let db: SupabaseClient;
const numbers = (...rows: object[]) => {
  state = fakeDb({ tables: { whatsapp_config: rows.map((r) => ({ ...r })) } });
  db = fakeClient(state) as unknown as SupabaseClient;
};

beforeEach(() => {
  vi.stubEnv('OPENWA_API_KEY', 'admin-key');
  vi.stubEnv('OPENWA_WEBHOOK_BASE_URL', 'http://host.docker.internal:3000');
});

describe('connectOpenWANumber', () => {
  const connect = () =>
    connectOpenWANumber({
      db,
      accountId: 'acc',
      userId: 'boss',
      label: '',
      personal: false,
    });

  it('makes the first company number the default beside an automation one', async () => {
    numbers(automation);
    expect((await connect()).status).toBe(200);
    const saved = state.tables.whatsapp_config[1];
    expect(saved).toMatchObject({ is_primary: true });
    expect(saved).not.toHaveProperty('automation_only');
  });

  it('keeps a second company number non-default', async () => {
    numbers(company);
    await connect();
    expect(state.tables.whatsapp_config[1].is_primary).toBe(false);
  });
});

describe('loadOpenWARow', () => {
  const load = (configId: string, more: object = {}) =>
    loadOpenWARow(db, { accountId: 'acc', configId, ...more });

  it('reads the automation number as absent unless it is asked for', async () => {
    numbers(automation, company);
    expect(await load('auto-1')).toBeNull();
    expect(await load('auto-1', { includePersonal: true })).toBeNull();
    expect(await load('auto-1', { ownerId: 'boss' })).toBeNull();
    expect(await load('shared-1')).toMatchObject({ id: 'shared-1' });
  });

  it('matches nothing else with automation', async () => {
    numbers(automation, company);
    const more = { automation: true };
    expect(await load('auto-1', more)).toMatchObject({ id: 'auto-1' });
    expect(await load('shared-1', more)).toBeNull();
  });
});

describe('promoteOldestToPrimary', () => {
  it('skips the older automation number', async () => {
    numbers(automation, company);
    await promoteOldestToPrimary(db, 'acc');
    expect(
      state.tables.whatsapp_config.filter((r) => r.is_primary).map((r) => r.id)
    ).toEqual(['shared-1']);
  });
});
