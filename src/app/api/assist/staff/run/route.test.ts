// Save on a note the staff assistant prepared, through the three routes
// the card's buttons call (pending/[id], staff/revise, staff/run) with
// the real guard, router and confirmation gate on fakes. The point: a
// note is written only after the person's own Save, exactly as they saw
// it, once, in their name, and by nobody else.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ACCOUNT, USER } from '@/lib/assist/test-fakes';
import { saveNote, type FetchLike } from '@/lib/staff-assist/client';
import { holdNotes } from '@/lib/staff-assist/hold-notes';
import type { NoteCard } from '@/lib/staff-assist/note-card';
import {
  createStaffAssistRouter,
  staffAssistContext,
} from '@/lib/staff-assist/router';
import {
  CONTACT,
  NOTE_ID,
  OTHER,
  PendingDb,
  personDb,
} from '@/lib/staff-assist/test-fakes';
import { staffAssistHandlers } from '@/lib/staff-assist/tools';

const m = vi.hoisted(() => ({
  account: vi.fn(),
  enabled: vi.fn(),
  admin: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.account,
  requireRole: m.account,
}));
vi.mock('@/lib/staff-assist/settings', () => ({
  readStaffAssistEnabled: m.enabled,
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: m.admin }));
vi.mock('@/lib/groups/server', () => ({ supabaseAdmin: m.admin }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: () => ({ success: true, limit: 9, remaining: 9, reset: 0 }),
}));

import { POST as decide } from '../../pending/[id]/route';
import { POST as revise } from '../revise/route';
import { POST as run } from './route';

const NOTE = 'She sends the salary certificate on Sunday';

let admin: PendingDb;
let person: ReturnType<typeof personDb>;

const as = (over: Record<string, unknown> = {}) =>
  m.account.mockResolvedValue({
    supabase: person.client,
    userId: USER,
    accountId: ACCOUNT,
    role: 'agent',
    salesRestricted: false,
    ...over,
  });

const request = (body: unknown) =>
  new Request('http://x/', { method: 'POST', body: JSON.stringify(body) });

/** The browser's fetch, answered by the routes themselves. */
const app: FetchLike = async (url, init) => {
  const req = new Request(`http://x${url}`, init);
  if (url === '/api/assist/staff/run') return run(req);
  if (url === '/api/assist/staff/revise') return revise(req);
  const id = /^\/api\/assist\/pending\/([^/]+)$/.exec(url)?.[1];
  if (!id) throw new Error(`no route for ${url}`);
  return decide(req, { params: Promise.resolve({ id }) });
};

/** A note as a question leaves it: held, its card on the screen. */
async function prepared(note = NOTE): Promise<NoteCard> {
  const deps = {
    userId: USER,
    accountId: ACCOUNT,
    rls: person.client,
    admin: admin.client,
  };
  const holder = holdNotes(
    createStaffAssistRouter(admin.client, staffAssistHandlers(deps)),
    deps,
    { own: [], assistant: [] }
  );
  await holder.router.execute(
    staffAssistContext({ userId: USER, accountId: ACCOUNT }),
    { tool: 'add_contact_note', args: { contactId: CONTACT, note } }
  );
  return holder.cards[0];
}

const runBody = (card: NoteCard, note = card.note) => ({
  pendingId: card.pendingId,
  tool: 'add_contact_note',
  args: { contactId: card.contactId, note },
});

const confirm = (card: NoteCard) =>
  app(`/api/assist/pending/${card.pendingId}`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'confirm', nonce: card.nonce }),
  });

async function refused(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect((await res.json()).code).toBe(code);
  expect(person.inserts).toEqual([]);
}

beforeEach(() => {
  vi.clearAllMocks();
  admin = new PendingDb();
  person = personDb();
  m.admin.mockReturnValue(admin.client);
  m.enabled.mockResolvedValue(true);
  as();
});

describe('saving a prepared note', () => {
  it('writes the note as shown, once, in the name of the person', async () => {
    const card = await prepared();
    expect(person.inserts).toEqual([]);
    expect(await saveNote(app, card, card.note)).toEqual({ ok: true, card });
    const row = {
      contact_id: CONTACT,
      account_id: ACCOUNT,
      user_id: USER,
      note_text: NOTE,
    };
    expect(person.inserts).toEqual([{ table: 'contact_notes', row }]);

    // A second press, or the request sent again, writes nothing more.
    expect(await saveNote(app, card, card.note)).toMatchObject({
      ok: false,
      error: 'changed',
    });
    expect((await run(request(runBody(card)))).status).toBe(409);
    expect(person.inserts).toHaveLength(1);
  });

  it('saves a changed text only after it was held and confirmed anew', async () => {
    const card = await prepared();
    const out = await saveNote(app, card, 'She sends it on Monday');
    expect(out).toMatchObject({ ok: true });
    expect(out.card.pendingId).not.toBe(card.pendingId);
    expect(person.inserts.map((i) => i.row.note_text)).toEqual([
      'She sends it on Monday',
    ]);
    expect(admin.held.map((h) => h.status)).toEqual(['denied', 'consumed']);
    expect(JSON.stringify([admin.calls, admin.inserts])).not.toMatch(
      /Monday|salary/
    );
  });

  it('says so when it may have been saved, and only then', async () => {
    const lost = await prepared();
    person.insertError = { code: '' };
    expect(await saveNote(app, lost, lost.note)).toEqual({
      ok: false,
      card: lost,
      error: 'unsure',
    });
    const failed = await prepared('Another');
    person.insertError = { code: '23514' };
    expect(await saveNote(app, failed, failed.note)).toMatchObject({
      error: 'failed',
    });
  });

  it('does not ask for Save again once the assistant is switched off', async () => {
    const card = await prepared();
    m.enabled.mockResolvedValue(false);
    for (const text of [card.note, 'On Monday'])
      expect(await saveNote(app, card, text)).toMatchObject({
        ok: false,
        error: 'failed',
      });
    expect(person.inserts).toEqual([]);
  });

  it('answers with the new note', async () => {
    const card = await prepared();
    await confirm(card);
    const res = await run(request(runBody(card)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: { noteId: NOTE_ID } });
  });
});

describe('POST /api/assist/staff/run refuses', () => {
  it('a note nobody confirmed', async () => {
    const card = await prepared();
    await refused(await run(request(runBody(card))), 409, 'NOT_CONFIRMED');
  });

  it('a dropped or expired one', async () => {
    const dropped = await prepared();
    await app(`/api/assist/pending/${dropped.pendingId}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'deny', nonce: dropped.nonce }),
    });
    await refused(await run(request(runBody(dropped))), 409, 'NOT_PENDING');

    const late = await prepared('Another');
    await confirm(late);
    admin.held[1].expires_at = new Date(Date.now() - 1).toISOString();
    await refused(await run(request(runBody(late))), 409, 'EXPIRED');
  });

  it('another text, or another customer, than the confirmed one', async () => {
    const card = await prepared();
    await confirm(card);
    await refused(
      await run(request(runBody(card, 'Something else'))),
      409,
      'HASH_MISMATCH'
    );
    await refused(
      await run(request(runBody({ ...card, contactId: OTHER }))),
      409,
      'HASH_MISMATCH'
    );
  });

  it.each([
    ['another person', { userId: OTHER }],
    ['another workspace', { accountId: OTHER }],
  ])('%s, answering as if there were none', async (_, over) => {
    const card = await prepared();
    await confirm(card);
    as(over);
    await refused(await run(request(runBody(card))), 409, 'NOT_FOUND');
    expect(admin.held[0].status).toBe('confirmed');
  });

  it('a customer the person can no longer open, and what the database refuses', async () => {
    const hidden = await prepared();
    await confirm(hidden);
    person.contact = null;
    await refused(await run(request(runBody(hidden))), 404, 'not_found');

    person = personDb();
    as();
    const card = await prepared();
    await confirm(card);
    person.insertError = { code: '42501' };
    const res = await run(request(runBody(card)));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('refused');
  });

  it.each([
    ['a viewer', { role: 'viewer' }],
    ['a bank guest', { role: 'bank_guest' }],
    ['a restricted sales department', { salesRestricted: true }],
  ])('%s, before the note is touched', async (_, over) => {
    const card = await prepared();
    await confirm(card);
    as(over);
    await refused(await run(request(runBody(card))), 403, 'staff_assist_role');
    expect(admin.held[0].status).toBe('confirmed');
  });

  it('while the assistant is switched off', async () => {
    const card = await prepared();
    await confirm(card);
    m.enabled.mockResolvedValue(false);
    await refused(await run(request(runBody(card))), 403, 'staff_assist_off');
  });

  it('a body that is no prepared note', async () => {
    const card = await prepared();
    const good = runBody(card);
    for (const bad of [
      null,
      { ...good, pendingId: 'p1' },
      { ...good, tool: 'send_message' },
      { ...good, args: { ...good.args, userId: OTHER } },
      { ...good, args: { ...good.args, note: ' ' } },
    ])
      await refused(await run(request(bad)), 400, 'bad_request');
  });
});

describe('POST /api/assist/staff/revise', () => {
  const body = (card: NoteCard, args: object = {}) => ({
    pendingId: card.pendingId,
    nonce: card.nonce,
    tool: 'add_contact_note',
    args: { contactId: card.contactId, note: 'On Monday', ...args },
  });

  it('holds the changed text for a new Save and writes nothing', async () => {
    const card = await prepared();
    const res = await revise(request(body(card)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      pendingId: admin.held[1].id,
      nonce: admin.held[1].nonce,
    });
    expect(admin.held.map((h) => h.status)).toEqual(['denied', 'pending']);
    expect(admin.rpcCalls('assist_pending_request')[1].p_run).toMatch(
      /^staff-assist-edit:/
    );
    expect(person.inserts).toEqual([]);
  });

  it('never moves a note to another customer', async () => {
    const card = await prepared();
    await refused(
      await revise(request(body(card, { contactId: OTHER }))),
      400,
      'not_editable'
    );
    expect(admin.held.map((h) => h.status)).toEqual(['pending']);
  });

  it("leaves another person's note alone, and one without its nonce", async () => {
    const card = await prepared();
    await refused(
      await revise(request({ ...body(card), nonce: 'x' })),
      400,
      'bad_request'
    );
    await refused(
      await revise(request({ ...body(card), nonce: 'b'.repeat(20) })),
      409,
      'BAD_NONCE'
    );
    as({ userId: OTHER });
    await refused(await revise(request(body(card))), 404, 'NOT_FOUND');
    expect(admin.held.map((h) => h.status)).toEqual(['pending']);
  });

  it('refuses while the assistant is off or not for the role', async () => {
    const card = await prepared();
    as({ role: 'viewer' });
    await refused(await revise(request(body(card))), 403, 'staff_assist_role');
    as();
    m.enabled.mockResolvedValue(false);
    await refused(await revise(request(body(card))), 403, 'staff_assist_off');
    expect(admin.held.map((h) => h.status)).toEqual(['pending']);
  });
});
