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

import { readCaseForKey } from './case-read';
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
