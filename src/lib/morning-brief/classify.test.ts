import { describe, expect, it } from 'vitest';

import { classifyBrief, classifyChat, classifyTask } from './classify';
import type { BriefChatFacts } from './types';

const NOW = Date.parse('2026-12-18T05:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

function chat(over: Partial<BriefChatFacts> = {}): BriefChatFacts {
  return {
    conversation_id: '11111111-1111-4111-8111-111111111111',
    contact_id: '22222222-2222-4222-8222-222222222222',
    contact_name: 'Customer A',
    assigned: true,
    owner: false,
    personal: false,
    opted_out: false,
    status: 'open',
    unread: 0,
    waiting_since: null,
    last_message_at: hoursAgo(3),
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
}

describe('classifyChat', () => {
  it('makes a customer waiting four hours or more urgent', () => {
    const item = classifyChat(chat({ waiting_since: hoursAgo(4) }), NOW);
    expect(item.priority).toBe('urgent');
    expect(item.reasons[0]).toBe('waiting_long');
  });

  it('makes a shorter wait high', () => {
    const item = classifyChat(chat({ waiting_since: hoursAgo(1) }), NOW);
    expect(item.priority).toBe('high');
    expect(item.reasons).toContain('waiting');
  });

  it('makes an unanswered mention urgent once it is old, high before', () => {
    expect(
      classifyChat(
        chat({ mentioned_at: hoursAgo(5), mentioned_by: 'Rahul' }),
        NOW
      ).priority
    ).toBe('urgent');
    expect(
      classifyChat(
        chat({ mentioned_at: hoursAgo(1), mentioned_by: 'Rahul' }),
        NOW
      ).priority
    ).toBe('high');
  });

  it('leaves an answered mention regular, and says it was a mention', () => {
    const item = classifyChat(
      chat({
        mentioned_at: hoursAgo(9),
        mentioned_by: 'Priya',
        answered_mention: true,
      }),
      NOW
    );
    expect(item.priority).toBe('regular');
    expect(item.reasons).toEqual(['mentioned']);
    expect(item.why).toContain('mentioned');
  });

  it('makes unread messages and voice notes high', () => {
    expect(classifyChat(chat({ unread: 3 }), NOW).priority).toBe('high');
    const voice = classifyChat(
      chat({ voice_notes: 2, waiting_since: hoursAgo(1) }),
      NOW
    );
    expect(voice.reasons).toContain('voice_note');
  });

  it('keeps a quiet chat of theirs regular', () => {
    const item = classifyChat(chat(), NOW);
    expect(item.priority).toBe('regular');
    expect(item.reasons).toEqual(['active']);
    expect(item.id).toBe('chat:11111111-1111-4111-8111-111111111111');
  });
});

describe('classifyTask', () => {
  const task = (dueHoursAgo: number) => ({
    id: '33333333-3333-4333-8333-333333333333',
    title: 'Call back',
    due_at: hoursAgo(dueHoursAgo),
    conversation_id: null,
    contact_id: null,
  });

  it('is urgent two days overdue, high before, nothing when not due', () => {
    expect(classifyTask(task(49), NOW)?.priority).toBe('urgent');
    expect(classifyTask(task(5), NOW)?.priority).toBe('high');
    expect(classifyTask(task(-2), NOW)).toBeNull();
  });
});

describe('classifyBrief', () => {
  it('sorts Urgent, High, Regular, the longest wait first', () => {
    const items = classifyBrief({
      chats: [
        chat({
          conversation_id: 'a'.repeat(8) + '-0000-4000-8000-000000000000',
        }),
        chat({
          conversation_id: 'b'.repeat(8) + '-0000-4000-8000-000000000000',
          waiting_since: hoursAgo(6),
        }),
        chat({
          conversation_id: 'c'.repeat(8) + '-0000-4000-8000-000000000000',
          waiting_since: hoursAgo(20),
        }),
        chat({
          conversation_id: 'd'.repeat(8) + '-0000-4000-8000-000000000000',
          unread: 2,
        }),
      ],
      tasks: [],
      now: NOW,
    });
    expect(items.map((i) => i.priority)).toEqual([
      'urgent',
      'urgent',
      'high',
      'regular',
    ]);
    expect(items[0].conversationId?.startsWith('cccc')).toBe(true);
  });
});
