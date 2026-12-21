import { describe, expect, it } from 'vitest';

import { classifyChat, classifyTask } from './classify';
import {
  BRIEF_MESSAGE_MAX,
  briefLogText,
  briefMessage,
  reasonLine,
} from './message';
import type { BriefChatFacts, BriefItem } from './types';

const NOW = Date.parse('2026-12-18T05:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
let n = 0;
const facts = (over: Partial<BriefChatFacts>): BriefChatFacts => {
  n += 1;
  const id = `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  return {
    conversation_id: id,
    contact_id: `c${id.slice(1)}`,
    contact_name: `Customer ${n}`,
    assigned: true,
    owner: false,
    personal: false,
    opted_out: false,
    status: 'open',
    unread: 0,
    waiting_since: null,
    last_message_at: hoursAgo(2),
    tag: null,
    customer_messages: 1,
    voice_notes: 0,
    last_staff_at: null,
    mentioned_at: null,
    mentioned_by: null,
    answered_mention: false,
    mention_note_id: null,
    ...over,
  };
};

describe('briefMessage', () => {
  it('writes urgent items in full with a link, high ones on a line, regular counted', () => {
    const urgent = {
      ...classifyChat(facts({ waiting_since: hoursAgo(19) }), NOW),
      summary: 'Sent his salary certificate.',
      next: 'Confirm it goes to the bank today',
    };
    const high = classifyChat(facts({ unread: 3 }), NOW);
    const regular = classifyChat(facts({}), NOW);
    const text = briefMessage({
      firstName: 'Sara',
      localDate: '2026-12-18',
      zone: 'Asia/Dubai',
      now: NOW,
      items: [urgent, high, regular],
      today: [
        {
          id: 'meeting:x',
          kind: 'meeting',
          title: 'Team huddle',
          start: '2026-12-18T06:30:00Z',
          allDay: false,
          location: null,
        },
      ],
      appUrl: 'https://crm.example.com',
    });
    expect(text).toContain(
      '*Good morning Sara, here is your brief for Fri 18 Dec*'
    );
    expect(text).toContain(
      '3 things need you today: 1 urgent, 1 high, 1 regular.'
    );
    expect(text).toContain('10:30 Team huddle');
    expect(text).toContain('Sent his salary certificate.');
    expect(text).toContain('Waiting for your reply for 19 h');
    expect(text).toContain('→ Confirm it goes to the bank today');
    expect(text).toContain(
      `https://crm.example.com/inbox?c=${urgent.conversationId}`
    );
    expect(text).toContain('2. Customer');
    expect(text).toContain('*REGULAR*: 1 more in your brief');
    expect(text).toContain('Full brief: https://crm.example.com/worklist');
  });

  it('says so when nothing waits, and stays under the limit when much does', () => {
    expect(
      briefMessage({
        firstName: null,
        localDate: '2026-12-18',
        zone: 'Asia/Dubai',
        now: NOW,
        items: [],
        today: [],
        appUrl: '',
      })
    ).toContain('Nothing is waiting on you');
    const many: BriefItem[] = Array.from({ length: 60 }, () => ({
      ...classifyChat(facts({ waiting_since: hoursAgo(30) }), NOW),
      summary: 's'.repeat(200),
      next: 'n'.repeat(140),
    }));
    const text = briefMessage({
      firstName: 'A',
      localDate: '2026-12-18',
      zone: 'Asia/Dubai',
      now: NOW,
      items: many,
      today: [],
      appUrl: 'https://crm.example.com',
    });
    expect(text.length).toBeLessThanOrEqual(BRIEF_MESSAGE_MAX);
    expect(text).toContain('Full brief:');
  });

  it('says how many reminders it moved, and keeps the drafts whole (458)', () => {
    const many: BriefItem[] = Array.from({ length: 60 }, () => ({
      ...classifyChat(facts({ waiting_since: hoursAgo(30) }), NOW),
      summary: 's'.repeat(200),
      next: 'n'.repeat(140),
    }));
    const drafts = `*DRAFTS READY*\n1. A\n${'d'.repeat(400)}`;
    const text = briefMessage({
      firstName: 'A',
      localDate: '2026-12-18',
      zone: 'Asia/Dubai',
      now: NOW,
      items: many,
      today: [],
      appUrl: 'https://crm.example.com',
      moved: 2,
      drafts,
    });
    expect(text).toContain(
      'I moved 2 reminders that were 2 days or more late to today.'
    );
    expect(text.endsWith(drafts)).toBe(true);
    expect(text.length).toBeLessThanOrEqual(4000);
  });

  it('numbers only the drafts when it carries some (458)', () => {
    const input = {
      firstName: 'A',
      localDate: '2026-12-18',
      zone: 'Asia/Dubai',
      now: NOW,
      items: [
        classifyChat(facts({ waiting_since: hoursAgo(30) }), NOW),
        classifyChat(facts({ unread: 3 }), NOW),
      ],
      today: [],
      appUrl: '',
    };
    const drafts = '*DRAFTS READY*\n\n1. Omar\nHello Omar';
    const numbered = (text: string) => text.match(/^\d+\. .*$/gm);
    const withDrafts = briefMessage({ ...input, drafts });
    expect(numbered(withDrafts)).toEqual(['1. Omar']);
    expect(withDrafts.match(/^• /gm)).toHaveLength(2);
    const without = briefMessage(input);
    expect(numbered(without)).toHaveLength(2);
    expect(without).not.toContain('•');
    // Somebody who approves drafts by number, on a day without any.
    const none = briefMessage({ ...input, numbersAreDrafts: true });
    expect(numbered(none)).toBeNull();
    expect(none.match(/^• /gm)).toHaveLength(2);
  });
});

describe('reasonLine / briefLogText', () => {
  it('names a mention and an overdue reminder', () => {
    const m = classifyChat(
      facts({ mentioned_at: hoursAgo(6), mentioned_by: 'Rahul' }),
      NOW
    );
    expect(reasonLine(m, NOW)).toBe('Rahul mentioned you in a note');
    const t = classifyTask(
      {
        id: 't',
        title: 'Send offer letter',
        due_at: hoursAgo(30),
        conversation_id: null,
        contact_id: null,
      },
      NOW
    )!;
    expect(reasonLine(t, NOW)).toBe(
      'Reminder "Send offer letter" overdue 1 day'
    );
  });

  it('logs counts only, never a name', () => {
    const item = classifyChat(facts({ unread: 1 }), NOW);
    const log = briefLogText([item], [], 'Automation');
    expect(log).toBe(
      'Morning brief: 0 urgent, 1 high, 0 regular, 0 today; from Automation'
    );
    expect(log).not.toContain(item.name ?? '');
  });
});
