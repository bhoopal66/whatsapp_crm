import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

import type { CaseListClaim } from './case-list-run';
import type { StaffAlertSendOutcome, StaffAlertSendRequest } from './send';
import { runUnfundedStaff } from './unfunded-run';

const NOW = new Date('2026-12-17T06:00:00Z');
const claim = (id: string, cases = 1): CaseListClaim => ({
  send_id: id,
  account_id: 'acc',
  full_name: 'Kabita Bista',
  phone: '971500000001',
  cases: Array.from({ length: cases }, (_, i) => ({
    id: `k${i}`,
    ref: 'SUB-26-00482',
    company: `Alpha Trading number ${i} with a rather long name LLC`,
    contact: 'Asha',
    bank: 'WIO',
    since: '2026-12-01T06:00:00Z',
    open: 'group',
  })),
  text: null,
});
const channel = {
  id: 'c1',
  provider: 'openwa',
  label: 'freeform 2',
  phoneNumberId: '97150',
  status: 'connected',
  isPersonal: false,
} as WhatsAppChannel;

let claims: CaseListClaim[];
let calls: Array<{ fn: string; args: Record<string, unknown> }>;
let asked: StaffAlertSendRequest[];
let answer: StaffAlertSendOutcome | null;
const admin = {
  rpc: async (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args });
    return {
      data: fn.endsWith('_claim') ? (claims.shift() ?? null) : null,
      error: null,
    };
  },
} as unknown as SupabaseClient;
const sleep = vi.fn(async () => {});
const run = () =>
  runUnfundedStaff(admin, {
    now: () => NOW,
    sleep,
    loadChannels: async () => [channel],
    loadAutomation: async () => null,
    send: async (req) => {
      asked.push(req);
      return (
        answer ?? { outcome: 'sent', text: req.messageText, messageId: 'm1' }
      );
    },
    appUrl: 'https://crm.example',
  });
const finishes = () =>
  calls.filter((c) => c.fn === 'staff_alert_finish').map((c) => c.args);

beforeEach(() => {
  claims = [claim('s1')];
  calls = [];
  asked = [];
  answer = null;
  sleep.mockClear();
});

describe('runUnfundedStaff', () => {
  it('sends the reminder and records it without a customer; no line in the chats', async () => {
    claims = [claim('s1'), claim('s2')];
    expect(await run()).toEqual({ sent: 2, failed: 0 });
    expect(asked[0].messageText).toContain('*Approved, not funded yet*');
    expect(asked[0].messageText).toContain('Alpha Trading number 0');
    expect(asked[0].idempotencyKey).toMatch(/^unfunded:s1:/);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.fn)).toEqual([
      'staff_alert_unfunded_claim',
      'staff_alert_finish',
      'staff_alert_unfunded_claim',
      'staff_alert_finish',
      'staff_alert_unfunded_claim',
    ]);
    expect(calls[0].args).toEqual({ p_now: NOW.toISOString() });
    expect(finishes()[0]).toMatchObject({
      p_outcome: 'sent',
      p_message_text: 'Summary of 1 case: WIO 1. Sent from freeform 2.',
    });
    expect(JSON.stringify(finishes())).not.toMatch(/Alpha|Asha|Kabita|9715000/);
  });

  it('sends a long list in several messages, as one reminder', async () => {
    claims = [claim('s1', 70)];
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    expect(asked.length).toBeGreaterThan(1);
    expect(new Set(asked.map((a) => a.idempotencyKey)).size).toBe(asked.length);
    expect(finishes()).toHaveLength(1);
    expect(finishes()[0].p_message_text).toContain('Summary of 70 cases');
  });

  it('never repeats one after an unclear answer', async () => {
    answer = { outcome: 'failed', text: null, error: 'uncertain: timeout' };
    expect(await run()).toEqual({ sent: 0, failed: 1 });
    expect(asked).toHaveLength(1);
    expect(finishes()).toEqual([
      expect.objectContaining({
        p_outcome: 'failed',
        p_error: 'uncertain: timeout',
      }),
    ]);
  });
});
