import { describe, expect, it } from 'vitest';

import { fakeSupabase, type FakeDb } from '@/lib/submission-groups/test-db';

import { caseChatPath } from './chat-link';

const ID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const aCase = (over: Record<string, unknown> = {}) => ({
  id: ID,
  account_id: 'a1',
  ref_year: 2026,
  ref_seq: 482,
  group_id: 'g1',
  contact_id: 'c1',
  ...over,
});
const group = (over: Record<string, unknown> = {}) => ({
  id: 'g1',
  status: 'ACTIVE',
  wa_mode: 'group',
  wa_group_id: '1203@g.us',
  ...over,
});
const chat = (id: string, last: string | null, over = {}) => ({
  id,
  account_id: 'a1',
  contact_id: 'c1',
  last_message_at: last,
  ...over,
});

/** Only what RLS would hand this person is in the tables. */
const path = (tables: FakeDb['tables'], ref = '26-482') =>
  caseChatPath(
    fakeSupabase({ tables }) as unknown as Parameters<typeof caseChatPath>[0],
    'a1',
    ref
  );
const chats = [
  chat('old', '2026-12-01T06:00:00Z'),
  chat('new', '2026-12-10T06:00:00Z'),
  chat('theirs', '2026-12-15T06:00:00Z', { contact_id: 'c2' }),
];

describe('where a case’s link leads', () => {
  it('is the WhatsApp group, else the newest chat, else the case', async () => {
    const all = { cases: [aCase()], conversations: chats };
    expect(await path({ ...all, submission_groups: [group()] })).toBe(
      '/submission-groups/g1'
    );
    for (const over of [
      { status: 'ENDED' },
      { wa_mode: 'none' },
      { wa_group_id: null },
    ])
      expect(await path({ ...all, submission_groups: [group(over)] })).toBe(
        '/inbox?c=new'
      );
    expect(await path({ cases: [aCase()] })).toBe(`/cases/${ID}`);
    expect(
      await path({ cases: [aCase({ group_id: null, contact_id: null })] })
    ).toBe(`/cases/${ID}`);
  });

  it('takes the number short or whole, or the id', async () => {
    const tables = { cases: [aCase(), aCase({ id: OTHER, ref_seq: 48 })] };
    for (const ref of [
      '26-482',
      'SUB-26-00482',
      'sub-26-482',
      'NEW-26-482',
      ID,
    ])
      expect(await path(tables, ref)).toBe(`/cases/${ID}`);
    expect(await path(tables, '26-48')).toBe(`/cases/${OTHER}`);
  });

  it('opens a link from a message only in the workspace it names', async () => {
    const mine = '96ced23a-c59b-4324-a02b-6064342c3f4a';
    const tables = { cases: [aCase({ account_id: mine })] };
    const open = (ref: string) =>
      caseChatPath(
        fakeSupabase({ tables }) as unknown as Parameters<
          typeof caseChatPath
        >[0],
        mine,
        ref
      );
    for (const ref of ['26-482-96ced2', '26-482-96CED2', '26-482'])
      expect(await open(ref)).toBe(`/cases/${ID}`);
    // The other workspace has a 26-482 of its own.
    for (const ref of ['26-482-0a1b2c', '26-482-96ced', '26-482-96ced23'])
      expect(await open(ref)).toBeNull();
  });

  it('finds nothing for a case of another year or workspace, or no reference at all', async () => {
    expect(await path({ cases: [aCase()] }, '25-482')).toBeNull();
    expect(await path({ cases: [aCase({ account_id: 'a2' })] })).toBeNull();
    for (const ref of ['', '482', '26-', '26-1234567890', '../cases', 'x'])
      expect(await path({ cases: [aCase()] }, ref)).toBeNull();
  });

  it('throws when the case could not be read, and opens the case when a chat could not', async () => {
    const tables = { cases: [aCase()] };
    const failing = (table: string) => {
      const db = fakeSupabase({ tables });
      const from = (name: string) => {
        const q = db.from(name);
        if (name === table)
          q.maybeSingle = async () =>
            ({ data: null, error: { message: 'down' } }) as never;
        return q;
      };
      return caseChatPath({ from } as never, 'a1', '26-482');
    };
    await expect(failing('cases')).rejects.toThrow('cases: down');
    expect(await failing('submission_groups')).toBe(`/cases/${ID}`);
    expect(await failing('conversations')).toBe(`/cases/${ID}`);
  });
});
