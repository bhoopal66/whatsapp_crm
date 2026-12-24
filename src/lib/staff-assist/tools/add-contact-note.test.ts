import { describe, expect, it } from 'vitest';

import { ACCOUNT, ctx, USER } from '@/lib/assist/test-fakes';

import { NOTE_MAX_CHARS } from '../note-card';
import { ASHA, CONTACT, NOTE_ID, OTHER, personDb } from '../test-fakes';
import {
  addContactNoteTool,
  heldNoteArgs,
  parseAddNoteArgs,
  prepareNote,
} from './add-contact-note';
import type { ReadToolDeps } from './common';

const NOTE = 'She sends the salary certificate on Sunday';

const deps = (db = personDb()): ReadToolDeps => ({
  userId: USER,
  accountId: ACCOUNT,
  rls: db.client,
  admin: personDb().client,
});

describe('parseAddNoteArgs', () => {
  it('takes exactly a contact id and the note as it will be stored', () => {
    const args = { contactId: CONTACT, note: NOTE };
    expect(parseAddNoteArgs(args)).toEqual(args);
    for (const bad of [
      null,
      [],
      'x',
      { contactId: CONTACT },
      { ...args, userId: OTHER },
      { ...args, contactId: 'asha' },
      { ...args, note: 5 },
      { ...args, note: '' },
      { ...args, note: ` ${NOTE}` },
      { ...args, note: 'x'.repeat(NOTE_MAX_CHARS + 1) },
    ])
      expect(parseAddNoteArgs(bad)).toBeNull();
  });
});

describe('prepareNote', () => {
  it('names the customer from the database, never from the model', async () => {
    const p = await prepareNote(deps(), {
      contactId: CONTACT,
      note: `  ${NOTE} `,
    });
    expect(p).toEqual({
      args: { contactId: CONTACT, note: NOTE },
      customer: { name: 'Asha Rao', phoneEnding: '4567' },
      masked: false,
    });
    await expect(
      prepareNote(deps(), { contactId: CONTACT, note: NOTE, name: 'Omar' })
    ).rejects.toThrow('unknown argument: name');
  });

  it('refuses a customer the person cannot open, or of another workspace', async () => {
    const args = { contactId: CONTACT, note: NOTE };
    await expect(prepareNote(deps(personDb(null)), args)).rejects.toThrow(
      'contact not found'
    );
    await expect(
      prepareNote(deps(personDb({ ...ASHA, account_id: OTHER })), args)
    ).rejects.toThrow('contact not found');
  });

  it('refuses a bad id, an empty note and one that is too long', async () => {
    await expect(
      prepareNote(deps(), { contactId: 'asha', note: NOTE })
    ).rejects.toThrow('contactId must be a contact id');
    for (const note of ['   ', 5, 'x'.repeat(NOTE_MAX_CHARS + 1)])
      await expect(
        prepareNote(deps(), { contactId: CONTACT, note })
      ).rejects.toThrow('note must be 1-1000 characters');
  });

  it('says when a mask is left in the text', async () => {
    const note = 'Her ID is [EID]';
    expect(
      (await prepareNote(deps(), { contactId: CONTACT, note })).masked
    ).toBe(true);
  });
});

describe('add_contact_note', () => {
  const held = heldNoteArgs({ contactId: CONTACT, note: NOTE });

  it('is held by its fingerprint, without its text', () => {
    expect(Object.keys(held)).toEqual(['contactId', 'noteHash']);
    expect(JSON.stringify(held)).not.toContain('salary');
  });

  it("saves the confirmed note on the person's own client, in their name", async () => {
    const db = personDb();
    const out = await addContactNoteTool(deps(db), NOTE)(held, ctx());
    expect(out).toEqual({ noteId: NOTE_ID });
    expect(db.inserts).toEqual([
      {
        table: 'contact_notes',
        row: {
          contact_id: CONTACT,
          account_id: ACCOUNT,
          user_id: USER,
          note_text: NOTE,
        },
      },
    ]);
  });

  it('writes nothing without a confirmed text, or with another one', async () => {
    const db = personDb();
    // The question's own loop builds the tool without one.
    await expect(addContactNoteTool(deps(db))(held, ctx())).rejects.toThrow(
      'refused'
    );
    await expect(
      addContactNoteTool(deps(db), 'Something else')(held, ctx())
    ).rejects.toThrow('refused');
    // What a model sends is no fingerprint.
    await expect(
      addContactNoteTool(deps(db), NOTE)(
        { contactId: CONTACT, note: NOTE },
        ctx()
      )
    ).rejects.toThrow('refused');
    expect(db.inserts).toEqual([]);
  });

  it('writes nothing for another person, workspace or a customer now hidden', async () => {
    const db = personDb();
    const run = addContactNoteTool(deps(db), NOTE);
    await expect(run(held, ctx({ userId: OTHER }))).rejects.toThrow(
      'not available'
    );
    await expect(run(held, ctx({ workspaceId: OTHER }))).rejects.toThrow(
      'not available'
    );
    db.contact = null;
    await expect(run(held, ctx())).rejects.toThrow('not_found');
    expect(db.inserts).toEqual([]);
  });

  it('tells a refusal, a failure and an unknown outcome apart', async () => {
    const outcome = async (code: string) => {
      const db = personDb();
      db.insertError = { code };
      return addContactNoteTool(deps(db), NOTE)(held, ctx()).then(
        () => 'saved',
        (err: Error) => err.message
      );
    };
    expect(await outcome('42501')).toBe('refused');
    // The database answered: nothing was written.
    for (const code of ['23514', '57014', 'PGRST116'])
      expect(await outcome(code)).toBe(`contact_notes: ${code}`);
    // Its answer never came: the note may be there.
    for (const code of ['', '08006', 'PGRST001', 'EPIPE'])
      expect(await outcome(code)).toBe('unsure');
  });
});
