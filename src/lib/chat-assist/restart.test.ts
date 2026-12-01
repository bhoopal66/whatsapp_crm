import { describe, expect, it } from 'vitest';

import type { DraftMessageRow } from '@/lib/ai/draft-prompt';

import {
  RESTART_QUIET_HOURS,
  chatPulse,
  quietDays,
  restartDraft,
  restartPlan,
  restartPromptNote,
} from './restart';

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const HOUR = 3_600_000;
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();
const row = (
  sender_type: string,
  hoursAgo: number,
  status: string | null = null
): DraftMessageRow => ({
  sender_type,
  content_type: 'text',
  content_text: 'x',
  created_at: at(hoursAgo),
  status,
});

describe('chatPulse', () => {
  it('is waiting when the customer wrote last, whatever the order given', () => {
    // Newest first, as the chat read returns them.
    expect(chatPulse([row('customer', 3), row('agent', 5)], NOW)).toEqual({
      state: 'waiting',
      sinceMs: 3 * HOUR,
    });
  });

  it('is quiet once we wrote last and two days passed', () => {
    expect(
      chatPulse(
        [row('agent', RESTART_QUIET_HOURS + 72), row('customer', 200)],
        NOW
      )
    ).toEqual({
      state: 'quiet',
      sinceMs: (RESTART_QUIET_HOURS + 72) * HOUR,
      customerEverWrote: true,
    });
    expect(chatPulse([row('bot', 10), row('customer', 20)], NOW)).toMatchObject(
      {
        state: 'active',
      }
    );
  });

  it('ignores a failed send, and sees a chat the customer never answered', () => {
    // Our last attempt failed: the customer is still the one waiting.
    expect(
      chatPulse([row('agent', 1, 'failed'), row('customer', 4)], NOW).state
    ).toBe('waiting');
    expect(chatPulse([row('template', 100)], NOW)).toEqual({
      state: 'quiet',
      sinceMs: 100 * HOUR,
      customerEverWrote: false,
    });
    expect(chatPulse([], NOW)).toEqual({ state: 'empty' });
  });
});

describe('the restart prompt', () => {
  it('asks for one short message that picks the chat up, or SKIP', () => {
    const note = restartPromptNote({
      state: 'quiet',
      sinceMs: 5 * 24 * HOUR,
      customerEverWrote: true,
    })!;
    expect(note).toContain('5 day(s)');
    expect(note).toContain('restarts the dialogue');
    expect(note).toContain('SKIP');
    expect(
      restartPromptNote({
        state: 'quiet',
        sinceMs: 90 * HOUR,
        customerEverWrote: false,
      })
    ).toContain('never replied');
    expect(restartPromptNote({ state: 'waiting', sinceMs: 1 })).toBeNull();
  });

  it('reads the model declining as no draft', () => {
    expect(restartDraft('SKIP')).toBeNull();
    expect(restartDraft(' skip. ')).toBeNull();
    expect(restartDraft('  Hi Rahul, did the statement arrive?  ')).toBe(
      'Hi Rahul, did the statement arrive?'
    );
    expect(quietDays(30 * HOUR)).toBe(1);
  });
});

describe('restartPlan', () => {
  const quiet = {
    state: 'quiet',
    sinceMs: 72 * HOUR,
    customerEverWrote: true,
  } as const;
  const active = {
    state: 'active',
    sinceMs: 2 * HOUR,
    customerEverWrote: true,
  } as const;

  it('answers a waiting customer with the plain draft prompt', () => {
    expect(restartPlan({ state: 'waiting', sinceMs: HOUR }, false)).toEqual({
      call: true,
      note: null,
    });
  });

  it('restarts a quiet chat, and an active one only when asked', () => {
    expect(restartPlan(quiet, false)).toMatchObject({
      call: true,
      note: expect.stringContaining('restarts'),
    });
    // No model call (and no spend) for a chat we wrote to recently.
    expect(restartPlan(active, false)).toEqual({ call: false });
    expect(restartPlan(active, true)).toMatchObject({
      call: true,
      note: expect.stringContaining('a few hours'),
    });
    expect(restartPlan({ state: 'empty' }, true)).toEqual({ call: false });
  });
});
