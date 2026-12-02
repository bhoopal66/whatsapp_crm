// The server port's remember with `replaces` (386): the /brain Replace…
// rules (case read check, same case, mark only when every chunk is new,
// a mark refusal keeps the note) on the inbox Assistant's path.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/brain/server', () => ({
  brainDeps: () => ({}),
  brainEnabled: vi.fn(),
  brainPages: () => ({}),
  brainStore: () => ({}),
}));
vi.mock('@/lib/cases/server', () => ({ caseStore: () => ({}) }));
vi.mock('@/lib/submission-groups/server', () => ({ supabaseAdmin: vi.fn() }));

import { BrainError } from '@/lib/brain/store';

import {
  chatAssistBrainPort,
  type ChatAssistBrainServerDeps,
} from './brain-server';

const USER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CONTACT = '77777777-7777-4777-8777-777777777777';
const OLD = '88888888-8888-4888-8888-888888888888';
const CASE = '99999999-9999-4999-8999-999999999999';

function deps(over: Partial<ChatAssistBrainServerDeps> = {}) {
  const caseGet = vi.fn(async () => ({ id: CASE, accountId: ACCOUNT }));
  const d = {
    ingest: vi.fn(async () => ({
      ok: true as const,
      itemIds: ['new1', 'new2'],
      existing: 0,
      skipped: 0,
    })),
    markDirty: vi.fn(async () => {}),
    markReplaced: vi.fn(async () => true),
    cases: () => ({ get: caseGet, role: vi.fn(async () => 'agent') }),
    caseGet,
    ...over,
  };
  return d;
}

const portWith = (d: ReturnType<typeof deps>) =>
  chatAssistBrainPort(
    { accountId: ACCOUNT, userId: USER, role: 'agent', salesRestricted: false },
    null,
    d as unknown as ChatAssistBrainServerDeps
  );

const ingestOpts = (d: ReturnType<typeof deps>) =>
  (d.ingest as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[3];

describe('chat assist remember, replacing an earlier item', () => {
  it('without replaces: the chat contact, no case, no mark', async () => {
    const d = deps();
    const r = await portWith(d).remember('Prefers English', CONTACT);
    expect(r).toEqual({
      ok: true,
      itemIds: ['new1', 'new2'],
      replaced: false,
      replaceError: null,
    });
    expect(ingestOpts(d)).toEqual({
      accountId: ACCOUNT,
      caseId: null,
      contactId: CONTACT,
      aiGenerated: true,
    });
    expect(d.markReplaced).not.toHaveBeenCalled();
  });

  it("stores in the old item's case (no contact: 194 derives it) and marks", async () => {
    const d = deps();
    const r = await portWith(d).remember('Prefers English', CONTACT, {
      itemId: OLD,
      caseId: CASE,
    });
    expect(d.caseGet).toHaveBeenCalled();
    expect(ingestOpts(d)).toMatchObject({ caseId: CASE, contactId: null });
    expect(d.markReplaced).toHaveBeenCalledWith(USER, ACCOUNT, OLD, 'new1');
    expect(r).toEqual({
      ok: true,
      itemIds: ['new1', 'new2'],
      replaced: true,
      replaceError: null,
    });
  });

  it('an old item with no case keeps the chat contact', async () => {
    const d = deps();
    await portWith(d).remember('x', CONTACT, { itemId: OLD, caseId: null });
    expect(ingestOpts(d)).toMatchObject({ caseId: null, contactId: CONTACT });
    expect(d.markReplaced).toHaveBeenCalled();
  });

  it('an unreadable case is not_found: nothing stored, nothing marked', async () => {
    const d = deps();
    // Another account's case, or none: loadCaseForCaller's 404.
    d.caseGet.mockResolvedValue(null as never);
    const r = await portWith(d).remember('x', CONTACT, {
      itemId: OLD,
      caseId: CASE,
    });
    expect(r).toEqual({ ok: false, reason: 'not_found' });
    expect(d.ingest).not.toHaveBeenCalled();
    expect(d.markReplaced).not.toHaveBeenCalled();
  });

  it('a chunk already stored is DUPLICATE_NOTE, no mark, the note kept', async () => {
    const d = deps({
      ingest: vi.fn(async () => ({
        ok: true as const,
        itemIds: ['old-chunk'],
        existing: 1,
        skipped: 0,
      })),
    } as never);
    const r = await portWith(d).remember('x', CONTACT, {
      itemId: OLD,
      caseId: null,
    });
    expect(r).toEqual({
      ok: true,
      itemIds: ['old-chunk'],
      replaced: false,
      replaceError: 'DUPLICATE_NOTE',
    });
    expect(d.markReplaced).not.toHaveBeenCalled();
  });

  it('a mark refusal keeps the note and reports its hint', async () => {
    const d = deps({
      markReplaced: vi.fn(async () => {
        throw new BrainError(
          'brain_item_mark_replaced',
          'NOT_ALLOWED',
          'P0001'
        );
      }),
    });
    const r = await portWith(d).remember('x', CONTACT, {
      itemId: OLD,
      caseId: null,
    });
    expect(r).toEqual({
      ok: true,
      itemIds: ['new1', 'new2'],
      replaced: false,
      replaceError: 'NOT_ALLOWED',
    });
    expect(d.markDirty).toHaveBeenCalled();
  });

  it('a redaction refusal stores nothing', async () => {
    const d = deps({ ingest: vi.fn(async () => ({ ok: false })) } as never);
    expect(
      await portWith(d).remember('x', CONTACT, { itemId: OLD, caseId: null })
    ).toEqual({ ok: false, reason: 'redaction' });
    expect(d.markReplaced).not.toHaveBeenCalled();
  });
});
