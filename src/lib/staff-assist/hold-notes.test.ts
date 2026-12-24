// Between the model and the guard: the real router, guard and
// confirmation gate on the fakes, so what is held, what the model reads
// and what the person's card shows are the real ones.
import { describe, expect, it, vi } from 'vitest';

import { ACCOUNT, USER } from '@/lib/assist/test-fakes';
import { redact } from '@/lib/memory/redact';

import {
  holdNotes,
  MAX_NOTES_PER_QUESTION,
  restoreOwnValues,
} from './hold-notes';
import { createStaffAssistRouter, staffAssistContext } from './router';
import { CONTACT, PendingDb, personDb } from './test-fakes';
import { staffAssistHandlers } from './tools';
import type { ReadToolDeps } from './tools/common';

const NOTE = 'She sends the salary certificate on Sunday';

const masked = (text: string): string => {
  const r = redact(text);
  if (!r.ok) throw new Error('not redactable');
  return r.text;
};

function setup(own: string[] = [], assistant: string[] = []) {
  const admin = new PendingDb();
  const person = personDb();
  const deps: ReadToolDeps = {
    userId: USER,
    accountId: ACCOUNT,
    rls: person.client,
    admin: admin.client,
  };
  const looked = vi.fn(async (): Promise<unknown> => ({ found: true }));
  const holder = holdNotes(
    createStaffAssistRouter(admin.client, {
      ...staffAssistHandlers(deps),
      get_contact: looked,
    }),
    deps,
    { own, assistant }
  );
  const ctx = staffAssistContext({ userId: USER, accountId: ACCOUNT });
  const propose = (note: unknown, contactId: string = CONTACT) =>
    holder.router.execute(ctx, {
      tool: 'add_contact_note',
      args: { contactId, note },
    });
  return { admin, person, looked, holder, ctx, propose };
}

describe('restoreOwnValues', () => {
  const said = 'Note for Asha: call her on 0501234567 or asha@example.com';
  const note = masked('Call her on 0501234567 or asha@example.com');

  it("puts back the person's own phone number and e-mail", () => {
    expect(note).not.toContain('0501234567');
    expect(restoreOwnValues(note, [said], [])).toBe(
      'Call her on 0501234567 or asha@example.com'
    );
  });

  it('leaves a mask the person did not type, or that a lookup or answer also held', () => {
    expect(restoreOwnValues(note, ['Note for Asha'], [])).toBe(note);
    expect(restoreOwnValues(note, [said], [`Phone: ${note}`])).toBe(note);
  });

  it('leaves a mask that a lookup returned unmasked for somebody else', () => {
    // A customer whose name is an e-mail address, as search_contacts has it.
    const found = JSON.stringify({ contacts: [{ name: 'info@acme.com' }] });
    expect(restoreOwnValues(note, [said], [found])).toBe(
      'Call her on 0501234567 or [EMAIL]'
    );
    expect(restoreOwnValues(note, [said], ['Call him on 0521234567'])).toBe(
      `Call her on ${masked('0501234567')} or asha@example.com`
    );
  });

  it('puts it back although an earlier note already had the same number', () => {
    expect(restoreOwnValues(note, [said], [`Text: ${said}`])).toBe(
      'Call her on 0501234567 or asha@example.com'
    );
  });

  it('leaves a mask that stands for two of their numbers', () => {
    const one = 'call 0501234567';
    const two = 'or 0521234567';
    expect(masked(two).split(' ')[1]).toBe(masked(one).split(' ')[1]);
    expect(restoreOwnValues(masked(one), [one, two], [])).toBe(masked(one));
  });

  it('leaves a mask they typed or pasted themselves', () => {
    const own = 'Her old address was [EMAIL], the new one is asha@example.com';
    expect(restoreOwnValues(masked(own), [own], [])).toBe(masked(own));
  });

  it('never puts an ID number back', () => {
    const id = 'Her Emirates ID is 784-1990-1234567-1';
    expect(masked(id)).not.toContain('784-1990');
    expect(restoreOwnValues(masked(id), [id], [])).toBe(masked(id));
  });
});

describe('holdNotes', () => {
  it('holds the note for the person and writes nothing', async () => {
    const { admin, person, holder, propose } = setup();
    const r = await propose(` ${NOTE} `);
    const [held] = admin.held;
    expect(r).toEqual({ status: 'needs_confirmation', pendingId: held.id });
    expect(holder.cards).toEqual([
      {
        pendingId: held.id,
        nonce: held.nonce,
        contactId: CONTACT,
        note: NOTE,
        customer: { name: 'Asha Rao', phoneEnding: '4567' },
        masked: false,
      },
    ]);
    expect(held.status).toBe('pending');
    expect(person.inserts).toEqual([]);
  });

  it('keeps the text out of everything the safety layer stores', async () => {
    const { admin, propose } = setup();
    await propose(NOTE);
    expect(Object.keys(admin.held[0].args as object)).toEqual([
      'contactId',
      'noteHash',
    ]);
    expect(JSON.stringify([admin.calls, admin.inserts])).not.toContain(
      'salary'
    );
  });

  it('holds nothing for a proposal that cannot be right', async () => {
    const { admin, holder, propose, person } = setup();
    expect(await propose('')).toEqual({
      status: 'error',
      message: 'note must be 1-1000 characters',
    });
    expect(await propose(NOTE, 'asha')).toMatchObject({ status: 'error' });
    person.contact = null;
    expect(await propose(NOTE)).toEqual({
      status: 'error',
      message: 'contact not found',
    });
    expect(admin.held).toEqual([]);
    expect(holder.cards).toEqual([]);
  });

  it("a model's own pending id saves nothing, even of a confirmed note", async () => {
    const { admin, person, holder, ctx, propose } = setup();
    await propose(NOTE);
    admin.held[0].status = 'confirmed';
    const r = await holder.router.execute(ctx, {
      tool: 'add_contact_note',
      args: { contactId: CONTACT, note: 'Another one' },
      pendingId: admin.held[0].id,
    });
    expect(r.status).toBe('needs_confirmation');
    expect(admin.rpcCalls('assist_pending_consume')).toEqual([]);
    expect(admin.held[0].status).toBe('confirmed');
    expect(person.inserts).toEqual([]);
  });

  it('shows the same note once, and at most three in one question', async () => {
    const { admin, holder, propose } = setup();
    const first = await propose(NOTE);
    expect(await propose(NOTE)).toEqual(first);
    for (let i = 2; i <= MAX_NOTES_PER_QUESTION; i++)
      await propose(`Note ${i}`);
    expect(await propose('One too many')).toEqual({
      status: 'error',
      message: 'at most 3 notes per question',
    });
    expect(admin.held).toHaveLength(3);
    expect(holder.cards).toHaveLength(3);
  });

  it('says so in words when five suggestions already wait', async () => {
    const { admin, holder, propose } = setup();
    const rpc = admin.rpc.bind(admin);
    admin.rpc = async (fn, args) =>
      fn === 'assist_pending_request'
        ? { data: [], error: null }
        : rpc(fn, args);
    const r = await propose(NOTE);
    expect(r).toMatchObject({ status: 'error' });
    expect(JSON.stringify(r)).toContain('5 suggestions waiting');
    expect(holder.cards).toEqual([]);
  });

  it("puts the person's own number back, unless a lookup returned the same mask", async () => {
    const said = 'Add a note to Asha: call her on 0501234567';
    const note = masked('Call her on 0501234567');
    const mine = setup([said]);
    await mine.propose(note);
    expect(mine.holder.cards[0]).toMatchObject({
      note: 'Call her on 0501234567',
      masked: false,
    });

    const met = setup([said]);
    met.looked.mockResolvedValueOnce({ text: note });
    await met.holder.router.execute(met.ctx, {
      tool: 'get_contact',
      args: { contactId: CONTACT },
    });
    await met.propose(note);
    expect(met.holder.cards[0]).toMatchObject({ note, masked: true });
  });

  it('gives up the held notes of a run nobody will see', async () => {
    const { admin, holder, propose } = setup();
    await propose(NOTE);
    await propose('Another');
    await holder.release();
    expect(admin.held.map((h) => h.status)).toEqual(['denied', 'denied']);
  });
});
