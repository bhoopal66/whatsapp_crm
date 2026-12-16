import { describe, expect, it } from 'vitest';

import type { ConversationNote } from '@/lib/inbox/notes';
import type { ConversationEvent, Message } from '@/types';

import {
  buildTimelineGroups,
  startsMessageRun,
  type TimelineItem,
} from './timeline';

const msg = (id: string, at: string) =>
  ({ id, created_at: at }) as unknown as Message;
const note = (id: string, at: string) =>
  ({ id, created_at: at, kind: 'channel_switched' }) as ConversationEvent;

const flat = (groups: ReturnType<typeof buildTimelineGroups>) =>
  groups.flatMap((g) =>
    g.items.map((i) =>
      i.kind === 'message'
        ? i.message.id
        : i.kind === 'event'
          ? `note:${i.event.id}`
          : `team:${i.note.id}`
    )
  );

const teamNote = (id: string, at: string) =>
  ({ id, created_at: at }) as unknown as ConversationNote;

describe('buildTimelineGroups', () => {
  it('interleaves team notes (241) with messages and events by time', () => {
    const groups = buildTimelineGroups(
      [msg('m1', '2026-09-25T10:00:00Z'), msg('m2', '2026-09-25T10:05:00Z')],
      [note('e1', '2026-09-25T10:03:00Z')],
      false,
      [
        teamNote('n2', '2026-09-25T10:06:00Z'),
        teamNote('n1', '2026-09-25T10:01:00Z'),
      ]
    );
    expect(flat(groups)).toEqual(['m1', 'team:n1', 'note:e1', 'm2', 'team:n2']);
  });

  it('places a switch note between the messages either side of it', () => {
    const groups = buildTimelineGroups(
      [msg('m1', '2026-09-25T10:00:00Z'), msg('m2', '2026-09-25T10:05:00Z')],
      [note('e1', '2026-09-25T10:02:00Z')],
      false
    );
    expect(flat(groups)).toEqual(['m1', 'note:e1', 'm2']);
  });

  it('folds the To submit reminders nobody wrote between, by case (442)', () => {
    const reminder = (id: string, day: number, caseId: string) =>
      ({
        ...note(id, `2026-12-${day}T06:00:00Z`),
        kind: 'to_submit_reminder',
        details: { case_id: caseId },
      }) as ConversationEvent;
    const groups = buildTimelineGroups(
      [msg('m1', '2026-12-12T10:00:00Z')],
      [
        reminder('a10', 10, 'a'),
        reminder('a11', 11, 'a'),
        reminder('b11', 11, 'b'),
        reminder('a13', 13, 'a'),
        note('switch', '2026-12-14T06:00:00Z'),
        reminder('a15', 15, 'a'),
      ],
      false
    );
    expect(flat(groups)).toEqual([
      'note:a11',
      'note:b11',
      'm1',
      'note:a13',
      'note:switch',
      'note:a15',
    ]);
    const earlier = groups
      .flatMap((g) => g.items)
      .map((i) => (i.kind === 'event' ? i.earlier : undefined));
    expect(earlier).toEqual([1, undefined, undefined, undefined, undefined, undefined]);
    // The day a folded one was on is not left behind, empty.
    expect(groups).toHaveLength(5);
  });

  it('puts a note after a message with the same timestamp', () => {
    const groups = buildTimelineGroups(
      [msg('m1', '2026-09-25T10:00:00Z')],
      [note('e1', '2026-09-25T10:00:00Z')],
      false
    );
    expect(flat(groups)).toEqual(['m1', 'note:e1']);
  });

  it('shows a note on a thread with no messages yet', () => {
    expect(
      flat(buildTimelineGroups([], [note('e1', '2026-09-25T10:00:00Z')], false))
    ).toEqual(['note:e1']);
  });

  it('holds back notes older than the loaded page while older messages are unloaded', () => {
    const groups = buildTimelineGroups(
      [msg('m5', '2026-09-25T10:00:00Z')],
      [
        note('old', '2026-09-20T10:00:00Z'),
        note('new', '2026-09-25T11:00:00Z'),
      ],
      true
    );
    expect(flat(groups)).toEqual(['m5', 'note:new']);
  });

  it('orders notes that arrive out of order', () => {
    const groups = buildTimelineGroups(
      [],
      [note('b', '2026-09-25T11:00:00Z'), note('a', '2026-09-25T10:00:00Z')],
      false
    );
    expect(flat(groups)).toEqual(['note:a', 'note:b']);
  });

  it('starts a new day group at a date change', () => {
    const groups = buildTimelineGroups(
      [msg('m1', '2026-09-24T10:00:00Z'), msg('m2', '2026-09-26T10:00:00Z')],
      [],
      false
    );
    expect(groups).toHaveLength(2);
  });
});

describe('startsMessageRun', () => {
  const from = (
    id: string,
    sender_type: Message['sender_type']
  ): TimelineItem => ({
    kind: 'message',
    message: { id, sender_type } as Message,
  });
  const noteItem: TimelineItem = {
    kind: 'event',
    event: note('e1', '2026-09-25T10:00:00Z'),
  };

  it('opens a run at the first message and wherever the side changes', () => {
    const items = [
      from('c1', 'customer'),
      from('c2', 'customer'),
      from('a1', 'agent'),
      from('b1', 'bot'),
      from('c3', 'customer'),
    ];
    expect(items.map((_, i) => startsMessageRun(items, i))).toEqual([
      true,
      false,
      true,
      false,
      true,
    ]);
  });

  it('treats a note as a break, and is false for the note itself', () => {
    const items = [from('a1', 'agent'), noteItem, from('a2', 'agent')];
    expect(items.map((_, i) => startsMessageRun(items, i))).toEqual([
      true,
      false,
      true,
    ]);
  });
});
