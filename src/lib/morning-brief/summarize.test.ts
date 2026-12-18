import { describe, expect, it } from 'vitest';

import { classifyChat } from './classify';
import {
  applySummaries,
  buildSummaryPrompt,
  parseSummaries,
  pickForSummary,
  SUMMARY_MAX_CHARS,
} from './summarize';
import type { BriefChatFacts } from './types';

const NOW = Date.parse('2026-12-18T05:00:00Z');
const facts = (id: string, name: string | null): BriefChatFacts => ({
  conversation_id: id,
  contact_id: `c-${id}`,
  contact_name: name,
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
});

describe('buildSummaryPrompt', () => {
  it('puts each chat in its own block by ref, never the database id', () => {
    const item = classifyChat(facts('conv-1', 'Sara <b>'), NOW);
    const msgs = buildSummaryPrompt([
      {
        ref: 'c1',
        item,
        rows: [
          {
            sender_type: 'customer',
            content_type: 'text',
            content_text: 'Is my loan approved?',
            created_at: '2026-12-17T10:00:00Z',
          },
          {
            sender_type: 'customer',
            content_type: 'audio',
            content_text: null,
            created_at: '2026-12-17T10:01:00Z',
          },
        ],
      },
    ]);
    expect(msgs).toHaveLength(1);
    const text = msgs![0].content as string;
    expect(text).toContain('<chat id="c1" customer="Sara ‹b›">');
    expect(text).toContain('Is my loan approved?');
    expect(text).toContain('voice note');
    expect(text).not.toContain('conv-1');
  });

  it('has nothing to ask when no chat has a message', () => {
    const item = classifyChat(facts('conv-1', null), NOW);
    expect(buildSummaryPrompt([{ ref: 'c1', item, rows: [] }])).toBeNull();
  });
});

describe('parseSummaries', () => {
  it('keeps known refs once, clipped, and drops the rest', () => {
    const long = 'x'.repeat(SUMMARY_MAX_CHARS + 50);
    const out = parseSummaries(
      [
        '```json',
        '{"id": "c1", "summary": "Waiting on salary letter.", "next": "Ask for it"}',
        '{"id": "c1", "summary": "second answer"}',
        `{"id": "c2", "summary": "${long}"}`,
        '{"id": "c9", "summary": "unknown"}',
        'not json',
        '```',
      ].join('\n'),
      new Set(['c1', 'c2'])
    );
    expect(out.get('c1')).toEqual({
      summary: 'Waiting on salary letter.',
      next: 'Ask for it',
    });
    expect(out.get('c2')?.summary).toHaveLength(SUMMARY_MAX_CHARS);
    expect(out.get('c2')?.next).toBeNull();
    expect(out.has('c9')).toBe(false);
  });
});

describe('applySummaries / pickForSummary', () => {
  it('puts lines on the matching chat items only', () => {
    const a = classifyChat(facts('a', 'A'), NOW);
    const b = classifyChat(facts('b', 'B'), NOW);
    const picked = pickForSummary([a, b]);
    expect(picked).toHaveLength(2);
    const out = applySummaries(
      [a, b],
      [{ ref: 'c1', item: a, rows: [] }],
      new Map([['c1', { summary: 'S', next: 'N' }]])
    );
    expect(out[0].summary).toBe('S');
    expect(out[1].summary).toBeNull();
  });

  it('never picks a personal chat', () => {
    const mine = classifyChat({ ...facts('p', 'P'), personal: true }, NOW);
    const work = classifyChat(facts('w', 'W'), NOW);
    expect(pickForSummary([mine, work]).map((i) => i.id)).toEqual([work.id]);
  });
});
