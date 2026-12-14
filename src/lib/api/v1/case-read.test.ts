// readCaseForKey: the case routes' own check (loadCaseForCaller) as the
// key's creator; a case they cannot open is null, other failures throw.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ load: vi.fn(), checklist: vi.fn() }));

vi.mock('@/lib/cases/http', async (orig) => ({
  ...(await orig<typeof import('@/lib/cases/http')>()),
  loadCaseForCaller: m.load,
}));
vi.mock('@/lib/cases/server', () => ({
  caseStore: (accountId: string) => ({ accountId }),
  caseToolsStore: () => ({ checklist: m.checklist }),
}));

import type { SupabaseClient } from '@supabase/supabase-js';
import { creatorSalesRestricted, readCaseForKey } from './case-read';
import { CaseHttpError } from '@/lib/cases/http';

const reader = { accountId: 'acct', userId: 'creator' };

beforeEach(() => {
  vi.clearAllMocks();
  m.checklist.mockResolvedValue({ items: [], missing: [] });
});

describe('readCaseForKey', () => {
  it("loads the case as the reader, on the reader's account, with its checklist", async () => {
    m.load.mockResolvedValue({ case: { id: 'c1' }, role: 'agent' });
    expect(await readCaseForKey(reader, 'c1')).toEqual({
      case: { id: 'c1' },
      checklist: { items: [], missing: [] },
    });
    expect(m.load).toHaveBeenCalledWith(reader, 'c1', { accountId: 'acct' });
    expect(m.checklist).toHaveBeenCalledWith('c1');
  });

  it('is null for a case the reader cannot open, reading no checklist', async () => {
    m.load.mockRejectedValue(new CaseHttpError(404, 'Case not found'));
    expect(await readCaseForKey(reader, 'c1')).toBeNull();
    expect(m.checklist).not.toHaveBeenCalled();
  });

  it('throws anything else', async () => {
    m.load.mockRejectedValue(new Error('db down'));
    await expect(readCaseForKey(reader, 'c1')).rejects.toThrow('db down');
  });
});

describe('creatorSalesRestricted', () => {
  // The profile read (filters recorded) and the department_restricted call.
  function fakeDb(
    profile: { data: unknown; error: unknown },
    rpc: { data: unknown; error: unknown } = { data: false, error: null }
  ) {
    const eq = vi.fn();
    const q = {
      select: () => q,
      eq: (col: string, val: string) => (eq(col, val), q),
      maybeSingle: async () => profile,
    };
    const db = { from: vi.fn(() => q), rpc: vi.fn(async () => rpc) };
    return { db: db as unknown as SupabaseClient, eq, rpc: db.rpc };
  }
  const agent = (department: string) => ({
    data: { account_role: 'agent', department },
    error: null,
  });

  it("reads the creator's profile in the key's workspace and asks for their department", async () => {
    const f = fakeDb(agent('hr'), { data: true, error: null });
    expect(await creatorSalesRestricted(f.db, reader)).toBe(true);
    expect(f.eq).toHaveBeenCalledWith('user_id', 'creator');
    expect(f.eq).toHaveBeenCalledWith('account_id', 'acct');
    expect(f.rpc).toHaveBeenCalledWith('department_restricted', {
      p_account: 'acct',
      p_department: 'hr',
    });
  });

  it('is false when the department is not kept out', async () => {
    const f = fakeDb(agent('sales'), { data: false, error: null });
    expect(await creatorSalesRestricted(f.db, reader)).toBe(false);
  });

  it.each(['owner', 'admin'])(
    'never restricts an %s, asking nothing',
    async (role) => {
      const f = fakeDb({
        data: { account_role: role, department: 'hr' },
        error: null,
      });
      expect(await creatorSalesRestricted(f.db, reader)).toBe(false);
      expect(f.rpc).not.toHaveBeenCalled();
    }
  );

  it('is false for a creator with no profile here (the case reads refuse them)', async () => {
    const f = fakeDb({ data: null, error: null });
    expect(await creatorSalesRestricted(f.db, reader)).toBe(false);
    expect(f.rpc).not.toHaveBeenCalled();
  });

  it('is false when department_restricted fails, as in the app', async () => {
    const f = fakeDb(agent('hr'), { data: null, error: { message: 'boom' } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await creatorSalesRestricted(f.db, reader)).toBe(false);
    err.mockRestore();
  });

  it('throws when the profile cannot be read', async () => {
    const f = fakeDb({ data: null, error: new Error('db down') });
    await expect(creatorSalesRestricted(f.db, reader)).rejects.toThrow(
      'db down'
    );
  });
});
