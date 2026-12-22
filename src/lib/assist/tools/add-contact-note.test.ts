import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const m = vi.hoisted(() => ({ canRead: vi.fn(), add: vi.fn() }));
vi.mock('@/lib/memory/store', () => ({
  MemoryStore: class {
    canRead = m.canRead;
  },
}));
vi.mock('@/lib/memory/staff', () => ({ addStaffMemory: m.add }));

import type { AssistContext } from '../guard';
import { addContactNoteTool } from './add-contact-note';
import type { ReadToolDeps } from './common';

const USER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const ctx: AssistContext = { runId: 'r', userId: USER, workspaceId: ACCOUNT };

const rls = (data: unknown): SupabaseClient =>
  ({
    from: () => {
      const c: Record<string, unknown> = {};
      c.select = () => c;
      c.eq = () => c;
      c.maybeSingle = async () => ({ data, error: null });
      return c;
    },
  }) as unknown as SupabaseClient;

const deps = (over: Partial<ReadToolDeps> = {}): ReadToolDeps => ({
  userId: USER,
  accountId: ACCOUNT,
  rls: rls({ id: CONTACT, account_id: ACCOUNT }),
  admin: {} as SupabaseClient,
  role: 'agent',
  staffMemory: { memory: {}, vault: null } as ReadToolDeps['staffMemory'],
  ...over,
});
const run = (
  d: ReadToolDeps,
  args: unknown = { contactId: CONTACT, note: 'prefers calls after 5pm' }
) => addContactNoteTool(d)(args, ctx);

describe('add_contact_note', () => {
  it('saves a verified fact for the caller and does not echo the note', async () => {
    m.canRead.mockResolvedValue(true);
    m.add.mockResolvedValue({ ok: true });
    const out = (await run(deps())) as Record<string, unknown>;
    expect(m.add).toHaveBeenCalledWith(expect.anything(), {
      accountId: ACCOUNT,
      userId: USER,
      scope: { type: 'contact', id: CONTACT },
      content: 'prefers calls after 5pm',
      kind: 'fact',
    });
    expect(out).toMatchObject({ added: true, contactId: CONTACT });
    expect(JSON.stringify(out)).not.toContain('5pm');
  });

  it('fails closed without a role, below agent, or without the memory deps', async () => {
    m.add.mockClear();
    for (const over of [
      { role: undefined },
      { role: 'viewer' as const },
      { staffMemory: undefined },
    ])
      await expect(run(deps(over))).rejects.toThrow('not available');
    expect(m.add).not.toHaveBeenCalled();
  });

  it("reads as 'not found' for a contact RLS hides, another workspace's, or memory the caller cannot read", async () => {
    m.add.mockClear();
    await expect(run(deps({ rls: rls(null) }))).rejects.toThrow(
      'contact not found'
    );
    await expect(
      run(deps({ rls: rls({ id: CONTACT, account_id: 'other' }) }))
    ).rejects.toThrow('contact not found');
    m.canRead.mockResolvedValue(false);
    await expect(run(deps())).rejects.toThrow('contact not found');
    expect(m.add).not.toHaveBeenCalled();
  });

  it('checks arguments: ids, note length, unknown keys', async () => {
    await expect(run(deps(), { contactId: 'x', note: 'n' })).rejects.toThrow(
      'contactId'
    );
    await expect(
      run(deps(), { contactId: CONTACT, note: '  ' })
    ).rejects.toThrow('note must be');
    await expect(
      run(deps(), { contactId: CONTACT, note: 'x'.repeat(1001) })
    ).rejects.toThrow('note must be');
    await expect(
      run(deps(), { contactId: CONTACT, note: 'n', confirm: true })
    ).rejects.toThrow('unknown argument');
  });

  it('refuses a run for another person or workspace', async () => {
    await expect(
      addContactNoteTool(deps())(
        { contactId: CONTACT, note: 'n' },
        { ...ctx, userId: 'someone-else' }
      )
    ).rejects.toThrow('not available');
  });

  it('turns a refused or unsafe store into a plain message', async () => {
    m.canRead.mockResolvedValue(true);
    m.add.mockResolvedValue({ ok: false, refused: 'TOKENIZE_FAILED' });
    await expect(run(deps())).rejects.toThrow('could not be saved safely');
    m.add.mockResolvedValue({ ok: false, refused: true, reason: 'secret' });
    await expect(run(deps())).rejects.toThrow('refused');
    await expect(run(deps())).rejects.not.toThrow('secret');
  });
});
