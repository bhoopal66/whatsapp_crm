import { describe, expect, it } from 'vitest';

import { classifyChat } from './classify';
import {
  canDraftItem,
  draftsOnOpen,
  firstOpenIndex,
  moveDefault,
  nextOpenIndex,
  reasonParts,
  taskIdOf,
} from './reasons';
import type { BriefChatFacts, BriefTaskItem, MorningBriefRow } from './types';

const NOW = Date.parse('2026-12-18T05:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const facts = (
  id: string,
  over: Partial<BriefChatFacts> = {}
): BriefChatFacts => ({
  conversation_id: id,
  contact_id: `c-${id}`,
  contact_name: null,
  assigned: true,
  owner: false,
  personal: false,
  opted_out: false,
  status: 'open',
  unread: 0,
  waiting_since: null,
  last_message_at: null,
  tag: null,
  customer_messages: 0,
  voice_notes: 0,
  last_staff_at: null,
  mentioned_at: null,
  mentioned_by: null,
  answered_mention: false,
  mention_note_id: null,
  ...over,
});

describe('reasonParts', () => {
  it('reads a wait in hours, then days', () => {
    expect(
      reasonParts(
        classifyChat(facts('a', { waiting_since: hoursAgo(5) }), NOW),
        NOW
      )[0]
    ).toEqual({
      key: 'reasonWaitingHours',
      values: { hours: 5 },
    });
    expect(
      reasonParts(
        classifyChat(facts('a', { waiting_since: hoursAgo(72) }), NOW),
        NOW
      )[0]
    ).toEqual({
      key: 'reasonWaitingDays',
      values: { days: 3 },
    });
  });

  it('falls back to new messages', () => {
    expect(reasonParts(classifyChat(facts('a'), NOW), NOW)).toEqual([
      { key: 'reasonActive', values: {} },
    ]);
  });
});

describe('walking through', () => {
  const row: Pick<MorningBriefRow, 'items' | 'item_states'> = {
    items: ['a', 'b', 'c'].map((id) => classifyChat(facts(id), NOW)),
    item_states: {
      'chat:a': { state: 'done', at: '' },
      'chat:c': { state: 'opened', at: '' },
    },
  };

  it('starts at the first item not done or put off, and skips handled ones', () => {
    expect(firstOpenIndex(row)).toBe(1);
    expect(nextOpenIndex(row, 1)).toBe(2);
    expect(nextOpenIndex(row, 2)).toBe(1);
    expect(
      nextOpenIndex(
        {
          ...row,
          item_states: Object.fromEntries(
            row.items.map((i) => [i.id, { state: 'later' as const, at: '' }])
          ),
        },
        0
      )
    ).toBe(-1);
  });
});

describe('taskIdOf / moveDefault', () => {
  it('reads a task item id only', () => {
    const id = '0f7a8427-4dc1-4d20-ad39-d108694ffb1d';
    expect(taskIdOf(`task:${id}`)).toBe(id);
    expect(taskIdOf(`chat:${id}`)).toBeNull();
  });

  it('starts a move at tomorrow 09:00', () => {
    expect(moveDefault(new Date(2026, 11, 31, 15, 30))).toBe(
      '2027-01-01T09:00'
    );
  });
});

describe('draftsOnOpen', () => {
  it('drafts for a customer waiting or with unread messages', () => {
    expect(draftsOnOpen(classifyChat(facts('a', { unread: 2 }), NOW))).toBe(
      true
    );
    expect(
      draftsOnOpen(
        classifyChat(facts('b', { waiting_since: hoursAgo(1) }), NOW)
      )
    ).toBe(true);
    expect(
      draftsOnOpen(
        classifyChat(facts('c', { waiting_since: hoursAgo(6) }), NOW)
      )
    ).toBe(true);
  });

  it('leaves the rest to the Draft button', () => {
    expect(
      draftsOnOpen(
        classifyChat(
          facts('d', { mentioned_at: hoursAgo(1), mentioned_by: 'X' }),
          NOW
        )
      )
    ).toBe(false);
    expect(
      draftsOnOpen(
        classifyChat(facts('e', { unread: 2, opted_out: true }), NOW)
      )
    ).toBe(false);
    expect(
      draftsOnOpen(classifyChat(facts('f', { unread: 2, personal: true }), NOW))
    ).toBe(false);
  });
});

describe('canDraftItem', () => {
  it('drafts for a customer chat', () => {
    expect(canDraftItem(classifyChat(facts('g', { unread: 1 }), NOW))).toBe(
      true
    );
    expect(
      canDraftItem(
        classifyChat(
          facts('h', { mentioned_at: hoursAgo(1), mentioned_by: 'X' }),
          NOW
        )
      )
    ).toBe(true);
  });

  it('never drafts for a personal chat, even by hand', () => {
    expect(
      canDraftItem(
        classifyChat(
          facts('p', {
            personal: true,
            mentioned_at: hoursAgo(1),
            mentioned_by: 'X',
          }),
          NOW
        )
      )
    ).toBe(false);
    expect(
      canDraftItem(classifyChat(facts('p2', { personal: true }), NOW))
    ).toBe(false);
  });

  it('never drafts for a customer who opted out, or for a reminder', () => {
    expect(
      canDraftItem(classifyChat(facts('o', { opted_out: true }), NOW))
    ).toBe(false);
    const task: BriefTaskItem = {
      id: 'task:00000000-0000-0000-0000-000000000001',
      kind: 'task',
      priority: 'high',
      reasons: ['reminder_overdue'],
      score: 1,
      conversationId: 'conv-1',
      contactId: null,
      name: null,
      summary: null,
      next: null,
      title: 'Call back',
      dueAt: hoursAgo(5),
    };
    expect(canDraftItem(task)).toBe(false);
  });
});

describe('a chat gone quiet', () => {
  it('is Regular, says how long, and drafts a check-in', () => {
    const item = classifyChat(
      facts('q', { last_message_at: hoursAgo(4 * 24 + 2) }),
      NOW
    );
    expect(item.priority).toBe('regular');
    expect(item.reasons).toEqual(['quiet']);
    expect(item.kind === 'chat' && item.quietDays).toBe(4);
    expect(reasonParts(item, NOW)).toEqual([
      { key: 'reasonQuiet', values: { days: 4 } },
    ]);
    expect(draftsOnOpen(item)).toBe(true);
  });

  it("is not quiet under 3 days, or when it is not the person's own", () => {
    expect(
      classifyChat(facts('r', { last_message_at: hoursAgo(47) }), NOW).reasons
    ).toEqual(['active']);
    expect(
      classifyChat(
        facts('s', {
          assigned: false,
          owner: false,
          last_message_at: hoursAgo(5 * 24),
        }),
        NOW
      ).reasons
    ).toEqual(['active']);
  });
});
