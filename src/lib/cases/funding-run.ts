/**
 * Approved cases that are not funded yet (451): the message to the
 * customer, once a week, into the case's WhatsApp group or else their
 * company chat. Run every minute by the automations cron.
 *
 * The SQL hands out one message at a time, already marked 'sending', and
 * decides everything about who and when. `case_funding_handoff` is the last
 * thing before the gateway and looks at the case once more: when it answers
 * false the row is settled already, and nothing is sent or finished here.
 * A message that certainly did not go out is 'held' (the SQL tries again)
 * or 'failed'; one that may have gone out is 'unconfirmed', never resent.
 *
 * One claim's failure never stops the next ones; a failed claim throws (the
 * cron logs it). Logs ids and codes only: no number, name or message.
 * Server-only; `admin` is the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { STAFF_ALERT_RUN_BUDGET_MS } from '@/lib/staff-alerts/runner';
import {
  isUnfundedTemplateUsable,
  unfundedCustomerText,
  unfundedTemplateParams,
  type UnfundedCustomerFacts,
} from '@/lib/staff-alerts/unfunded-message';
import { submissionGroupService } from '@/lib/submission-groups/server';
import {
  SubmissionGroupSendUnconfirmedError,
  SubmissionGroupSentNotRecordedError,
  SubmissionGroupSystemNotSentError,
  type SubmissionGroupService,
} from '@/lib/submission-groups/service';
import { loadChannels, type WhatsAppChannel } from '@/lib/whatsapp/channels';
import {
  CompanyChatRefusal,
  customerNumberRefusal,
  sendCompanyChatMessage,
} from '@/lib/whatsapp/company-chat-send';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

/**
 * Pause after a message before the next one: near-identical messages sent
 * back to back get a linked-device number restricted.
 */
export const FUNDING_SEND_GAP_MS = 5_000;

/** 451: a held message is tried this often a day. */
const TRIES_A_DAY = 3;

/** What case_funding_claim hands out. */
export type FundingClaim = UnfundedCustomerFacts & {
  id: string;
  attempt: number;
  claimed_at: string;
  account_id: string;
  case_id: string;
  /** The workspace's own wording; null: the built-in one. */
  text: string | null;
  template_name: string | null;
  template_language: string | null;
} & (
    | { route: 'group'; group_id: string }
    | { route: 'chat'; conversation_id: string; contact_id: string }
  );

export interface FundingRunDeps {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  loadChannels: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<WhatsAppChannel[]>;
  groups: (
    accountId: string,
    admin: SupabaseClient
  ) => Pick<SubmissionGroupService, 'sendSystem'>;
  sendToChat: typeof sendCompanyChatMessage;
}

export interface FundingRunResult {
  sent: number;
  held: number;
  /** Refused for good, or nobody knows whether it went out. */
  failed: number;
}

/** Refusals another try cannot change. After any other one it is held. */
const FINAL_REFUSALS = new Set([
  'automation_number',
  'conversation_missing',
  'invalid_number',
  'opted_out',
  'personal_number',
  'total_block',
]);

type Outcome =
  | { outcome: 'sent'; via: 'group' | 'text' | 'template' }
  | {
      outcome: 'unconfirmed';
      reason: string;
      via: 'group' | 'text' | 'template' | null;
    }
  | { outcome: 'held' | 'failed'; reason: string };

/** The hand-off of one claim, and what it answered: null before it. */
interface HandOff {
  answer: boolean | null;
  ask: () => Promise<boolean>;
}

const errorName = (err: unknown) =>
  err instanceof Error ? err.name : typeof err;

export async function runFundingMessages(
  admin: SupabaseClient,
  overrides: Partial<FundingRunDeps> = {}
): Promise<FundingRunResult> {
  const deps: FundingRunDeps = {
    now: () => new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    loadChannels,
    groups: submissionGroupService,
    sendToChat: sendCompanyChatMessage,
    ...overrides,
  };
  // One moment for the whole run: the claim never hands back a message
  // this run has tried.
  const startedAt = deps.now();
  const out: FundingRunResult = { sent: 0, held: 0, failed: 0 };
  let pause = false;

  while (
    deps.now().getTime() - startedAt.getTime() <
    STAFF_ALERT_RUN_BUDGET_MS
  ) {
    const { data, error } = await admin.rpc('case_funding_claim', {
      p_now: startedAt.toISOString(),
    });
    if (error) throw new Error(`case_funding_claim failed: ${error.message}`);
    const claim = data as FundingClaim | null;
    if (!claim) break;
    if (pause) await deps.sleep(FUNDING_SEND_GAP_MS);

    const handOff = handOffOf(admin, claim);
    let result: Outcome;
    try {
      result =
        claim.route === 'group'
          ? await sendToGroup(admin, deps, claim, handOff)
          : await sendToChat(admin, deps, claim, handOff);
    } catch (err) {
      console.error(
        '[cases] funding message broke off',
        claim.id,
        errorName(err)
      );
      result = handOff.answer
        ? {
            outcome: 'unconfirmed',
            reason: 'error',
            via: claim.route === 'group' ? 'group' : null,
          }
        : { outcome: 'held', reason: 'error' };
    }
    pause = handOff.answer === true;
    // The case changed meanwhile: the hand-off has settled the row.
    if (handOff.answer === false) {
      out.held += 1;
      continue;
    }
    // The gateway itself refused the day's last try: the next one is the
    // next message, so a dead number is not tried on every send day.
    if (
      result.outcome === 'held' &&
      handOff.answer &&
      claim.attempt >= TRIES_A_DAY
    )
      result = { outcome: 'failed', reason: result.reason };
    await finish(admin, claim, result);
    if (result.outcome === 'sent') out.sent += 1;
    else if (result.outcome === 'held') out.held += 1;
    else out.failed += 1;
  }
  return out;
}

function handOffOf(admin: SupabaseClient, claim: FundingClaim): HandOff {
  const handOff: HandOff = {
    answer: null,
    ask: async () => {
      const { data, error } = await admin.rpc('case_funding_handoff', {
        p_id: claim.id,
        p_claimed_at: claim.claimed_at,
      });
      if (error) {
        console.error(
          '[cases] funding message not handed off',
          claim.id,
          error.code ?? ''
        );
        return false;
      }
      handOff.answer = data === true;
      return handOff.answer;
    },
  };
  return handOff;
}

async function sendToGroup(
  admin: SupabaseClient,
  deps: FundingRunDeps,
  claim: FundingClaim & { route: 'group' },
  handOff: HandOff
): Promise<Outcome> {
  const { data: group, error } = await admin
    .from('submission_groups')
    .select('channel_id')
    .eq('account_id', claim.account_id)
    .eq('id', claim.group_id)
    .maybeSingle();
  if (error) throw new Error(`submission_groups read failed: ${error.code}`);
  const channel = (await deps.loadChannels(admin, claim.account_id)).find(
    (c) => c.id === group?.channel_id
  );
  // Asked before the group is: a message it stores and cannot send would
  // stand there as a failed one.
  if (!channel || isNumberDown(channel))
    return { outcome: 'held', reason: 'number_disconnected' };
  const refusal = customerNumberRefusal(channel);
  if (refusal) return { outcome: 'failed', reason: refusal };

  try {
    const res = await deps.groups(claim.account_id, admin).sendSystem({
      groupId: claim.group_id,
      kind: 'status_update',
      key: `funding:${claim.id}:${claim.attempt}`,
      text: unfundedCustomerText(claim, claim.text),
      beforeGateway: async () => {
        if (!(await handOff.ask())) throw new Error('not handed off');
      },
    });
    switch (res.status) {
      case 'sent':
        return { outcome: 'sent', via: 'group' };
      case 'duplicate':
        return res.sendStatus === 'sent'
          ? { outcome: 'sent', via: 'group' }
          : { outcome: 'unconfirmed', reason: 'duplicate', via: 'group' };
      case 'refused':
        return { outcome: 'held', reason: res.code.toLowerCase() };
      case 'blocked':
        return { outcome: 'failed', reason: res.reason };
      default: {
        const never: never = res;
        throw new Error(`unknown group answer ${String(never)}`);
      }
    }
  } catch (err) {
    if (err instanceof SubmissionGroupSentNotRecordedError)
      return { outcome: 'sent', via: 'group' };
    if (err instanceof SubmissionGroupSendUnconfirmedError)
      return {
        outcome: 'unconfirmed',
        reason: errorName(err.cause).toLowerCase(),
        via: 'group',
      };
    if (err instanceof SubmissionGroupSystemNotSentError)
      return { outcome: 'held', reason: 'not_sent' };
    throw err;
  }
}

async function sendToChat(
  admin: SupabaseClient,
  deps: FundingRunDeps,
  claim: FundingClaim & { route: 'chat' },
  handOff: HandOff
): Promise<Outcome> {
  try {
    const res = await deps.sendToChat(admin, {
      accountId: claim.account_id,
      conversationId: claim.conversation_id,
      contactId: claim.contact_id,
      text: unfundedCustomerText(claim, claim.text),
      template: {
        name: claim.template_name,
        language: claim.template_language,
        params: unfundedTemplateParams(claim),
        usable: isUnfundedTemplateUsable,
      },
      handOff: async () =>
        (await handOff.ask()) ? null : { outcome: 'held', reason: 'not_sent' },
      logAs: '[cases] funding',
    });
    // Only a hand-off answers 'lost', and this one never does.
    return res.outcome === 'lost'
      ? { outcome: 'held', reason: 'not_sent' }
      : res;
  } catch (err) {
    if (err instanceof CompanyChatRefusal)
      return {
        outcome: FINAL_REFUSALS.has(err.code) ? 'failed' : 'held',
        reason: err.code,
      };
    throw err;
  }
}

async function finish(
  admin: SupabaseClient,
  claim: FundingClaim,
  result: Outcome
): Promise<void> {
  const { error } = await admin.rpc('case_funding_finish', {
    p_id: claim.id,
    p_claimed_at: claim.claimed_at,
    p_outcome: result.outcome,
    // 451's CHECK.
    p_reason: 'reason' in result ? result.reason.slice(0, 200) : null,
    p_via: 'via' in result ? result.via : null,
  });
  if (error)
    console.error(
      '[cases] could not record funding message',
      claim.id,
      error.code ?? ''
    );
}
