import { describe, expect, it } from 'vitest';

import {
  GROUP_ACTIONS,
  INFO_SECTIONS,
  isPersonalGroup,
  PERSONAL_READ_ONLY,
  readOnlyBlocks,
  readOnlySections,
  reasonKey,
  refusalCode,
  type GroupBlocks,
} from './group-page';
import { mergeGroupList } from './merge-list';
import type { WhatsappGroupRow } from './types';
import { parseGroupList } from './ui';

const open = Object.fromEntries(
  GROUP_ACTIONS.map((a) => [a, null])
) as GroupBlocks;

describe('isPersonalGroup', () => {
  it('is a group with a personal owner (388)', () => {
    expect(isPersonalGroup({ personal_owner_id: 'u1' })).toBe(true);
  });
  it('is not a company group, an older answer or nothing', () => {
    expect(isPersonalGroup({ personal_owner_id: null })).toBe(false);
    expect(isPersonalGroup({})).toBe(false);
    expect(isPersonalGroup(null)).toBe(false);
  });
});

describe('readOnlyBlocks', () => {
  it('refuses every action but send on a personal group', () => {
    const out = readOnlyBlocks(open, true);
    for (const action of GROUP_ACTIONS) {
      expect(out[action]).toBe(action === 'send' ? null : PERSONAL_READ_ONLY);
    }
  });
  it("keeps the server's answer for send", () => {
    const out = readOnlyBlocks({ ...open, send: 'number_removed' }, true);
    expect(out.send).toBe('number_removed');
  });
  it('leaves a company group alone', () => {
    const blocks = { ...open, invite: 'not_allowed' as const };
    expect(readOnlyBlocks(blocks, false)).toBe(blocks);
  });
});

describe('readOnlySections', () => {
  it('shows only Members on a personal group', () => {
    expect(readOnlySections([...INFO_SECTIONS], true)).toEqual(['members']);
  });
  it('keeps every section of a company group', () => {
    expect(readOnlySections([...INFO_SECTIONS], false)).toEqual([
      ...INFO_SECTIONS,
    ]);
  });
});

describe('refusalCode', () => {
  it('reads the read-only refusal as code or as a bare error', () => {
    expect(refusalCode({ error: 'msg', code: PERSONAL_READ_ONLY })).toBe(
      PERSONAL_READ_ONLY
    );
    expect(refusalCode({ error: PERSONAL_READ_ONLY })).toBe(PERSONAL_READ_ONLY);
  });
  it('otherwise reads the code', () => {
    expect(refusalCode({ error: 'x', code: 'not_allowed' })).toBe(
      'not_allowed'
    );
    expect(refusalCode({ error: 'x' })).toBeUndefined();
    expect(refusalCode(null)).toBeUndefined();
  });
  it('has its own sentence', () => {
    expect(reasonKey(PERSONAL_READ_ONLY)).toBe(PERSONAL_READ_ONLY);
  });
});

describe('the list carries personal_owner_id', () => {
  const row = (id: string, owner: string | null): WhatsappGroupRow => ({
    id,
    account_id: 'a1',
    channel_id: 'c1',
    wa_group_id: `${id}@g.us`,
    name: id,
    description: null,
    icon_url: null,
    participants_count: 2,
    settings: {},
    our_role: 'member',
    created_by: null,
    personal_owner_id: owner,
    created_at: '2026-12-01T00:00:00Z',
    synced_at: null,
    last_message_at: null,
    left_at: null,
  });

  it('from the route to the client', () => {
    const items = mergeGroupList({
      groups: [row('p', 'u1'), row('c', null)],
      submissionRows: [],
      mirrorWaIds: new Set(),
      unread: new Map(),
      canManage: new Set(),
      channelOf: new Map(),
    });
    const parsed = parseGroupList(
      JSON.parse(JSON.stringify({ groups: items }))
    );
    const byId = new Map(parsed.map((g) => [g.id, g]));
    expect(isPersonalGroup(byId.get('p'))).toBe(true);
    expect(isPersonalGroup(byId.get('c'))).toBe(false);
  });
});
