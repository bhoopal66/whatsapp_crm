// ============================================================
// The time-based pass of the automations cron.
//
// For each active `time_based` automation that is due (`dueOccurrence`),
// reads the chats at its chat tag, claims (automation, chat, occurrence)
// in `automation_time_runs` (migration 344) and starts the automation
// for each chat it claimed. The claim comes first: a chat whose claim
// another pass already holds is not started again, so an overlapping or
// repeated cron starts each chat at most once per occurrence. A run that
// dies after its claim is not retried (at most once, as a step is).
//
// The audience is the open and pending chats at the tag (a closed chat
// is left alone) in id order during the grace window. A pass reads only the highest conversation id already claimed
// for the occurrence (one row, never the whole claim set, which PostgREST
// would cut at 1,000 rows), then the chats above it in id order. Chats
// are only ever offered in that order, so everything at or below the
// mark was already offered this occurrence; a chat tagged late with an id
// below the mark is not reached until the next occurrence.
//
// At most once a day, twice over: an automation whose schedule could
// come round more than once a day (`firesAtMostOnceADay`, refused on
// save since; one saved before is skipped here, logged by id once a
// pass), and a chat this automation already claimed for an occurrence
// in the last TIME_BASED_REPEAT_GAP_MS (a schedule edited to a later
// minute of a day that already ran) is left out. Automation sends have
// no daily cap and no quiet hours, so this is what keeps a company
// number from messaging the same customers hour after hour.
//
// Runs inside `after()` from `GET /api/automations/cron`, at most once
// a minute per process. Never throws.
// ============================================================

import { salesChatOnce } from '@/lib/ai/not-sales-chat';
import type { Automation } from '@/types';

import { supabaseAdmin } from './admin-client';
import { runAutomationForSubject } from './engine';
import {
  dueOccurrence,
  firesAtMostOnceADay,
  parseCron,
  TIME_BASED_GRACE_MS,
  TIME_BASED_REPEAT_GAP_MS,
  timeBasedSubjects,
  type TimeBasedCandidate,
  type TimeBasedConfig,
  type TimeBasedSubject,
} from './time-based';

/** Chats one automation starts in one pass; the rest go next minute. */
export const TIME_BASED_PER_PASS = 100;
const PAGE = 500;
/** Pages of tagged chats read for one automation in one pass. */
const MAX_PAGES = 20;
/** Chat ids in one read of earlier claims (kept short for the URL). */
const RECENT_CHUNK = 100;

export interface TimeBasedPassResult {
  due: number;
  started: number;
}

export async function runTimeBasedAutomations(
  now: Date = new Date()
): Promise<TimeBasedPassResult> {
  const result: TimeBasedPassResult = { due: 0, started: 0 };
  const db = supabaseAdmin();
  const { data: automations, error } = await db
    .from('automations')
    .select('*')
    .eq('trigger_type', 'time_based')
    .eq('is_active', true);
  if (error) {
    console.error('[automations] time-based read failed:', error.message);
    return result;
  }
  const tooOften: string[] = [];
  for (const automation of (automations ?? []) as Automation[]) {
    try {
      const cfg = automation.trigger_config as TimeBasedConfig;
      const schedule = typeof cfg?.schedule === 'string' ? cfg.schedule : null;
      if (parseCron(schedule) && !firesAtMostOnceADay(schedule)) {
        tooOften.push(automation.id);
        continue;
      }
      const occurrence = dueOccurrence(cfg, automation.created_at, now);
      if (!occurrence) continue;
      result.due += 1;
      result.started += await runOccurrence(automation, occurrence, now);
    } catch (err) {
      console.error(
        '[automations] time-based pass failed:',
        automation.id,
        err instanceof Error ? err.message : err
      );
    }
  }
  if (tooOften.length > 0) {
    console.warn(
      `[automations] time-based: skipped, schedule runs more than once a day: ${tooOften.join(',')}`
    );
  }
  return result;
}

/** The chats at the automation's tag, in id order, above `after`. */
function taggedChats(automation: Automation, after: string | null) {
  const cfg = automation.trigger_config as TimeBasedConfig;
  let q = supabaseAdmin()
    .from('conversations')
    .select(
      'id, contact_id, contact:contacts(opted_out_at, do_not_contact_at)',
      { count: 'exact' }
    )
    .eq('account_id', automation.account_id)
    .eq('chat_tag_id', cfg.chat_tag_id as string)
    .is('personal_owner_id', null)
    .neq('status', 'closed');
  if (typeof cfg.chat_sub_tag_id === 'string' && cfg.chat_sub_tag_id) {
    q = q.eq('chat_sub_tag_id', cfg.chat_sub_tag_id);
  }
  return after ? q.gt('id', after) : q;
}

/**
 * Of `ids`, the chats this automation holds a claim for at an
 * occurrence since `since`, the current one included. One read of the
 * claim table's primary key; at most a few rows per chat.
 */
async function recentlyClaimed(
  automationId: string,
  ids: string[],
  since: Date
): Promise<Set<string>> {
  const { data, error } = await supabaseAdmin()
    .from('automation_time_runs')
    .select('conversation_id')
    .eq('automation_id', automationId)
    .in('conversation_id', ids)
    .gte('occurrence_at', since.toISOString());
  if (error) throw new Error(`recent claims: ${error.message}`);
  return new Set(
    ((data ?? []) as { conversation_id: string }[]).map(
      (r) => r.conversation_id
    )
  );
}

async function runOccurrence(
  automation: Automation,
  occurrence: string,
  now: Date
): Promise<number> {
  const db = supabaseAdmin();

  const { data: top, error: topErr } = await db
    .from('automation_time_runs')
    .select('conversation_id')
    .eq('automation_id', automation.id)
    .eq('occurrence_at', occurrence)
    .order('conversation_id', { ascending: false })
    .limit(1);
  if (topErr) throw new Error(`claims: ${topErr.message}`);
  const mark =
    ((top ?? []) as { conversation_id: string }[])[0]?.conversation_id ?? null;

  const subjects: TimeBasedSubject[] = [];
  const none: ReadonlySet<string> = new Set();
  const since = new Date(now.getTime() - TIME_BASED_REPEAT_GAP_MS);
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await taggedChats(automation, mark)
      .order('id', { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`chats: ${error.message}`);
    const rows = (data ?? []) as unknown as TimeBasedCandidate[];
    const eligible = timeBasedSubjects(rows, none, rows.length);
    // A chat this automation ran for lately is left out, read a chunk
    // at a time and only as far as this pass still has room.
    for (
      let i = 0;
      i < eligible.length && subjects.length < TIME_BASED_PER_PASS;
      i += RECENT_CHUNK
    ) {
      const chunk = eligible.slice(i, i + RECENT_CHUNK);
      const recent = await recentlyClaimed(
        automation.id,
        chunk.map((s) => s.conversationId),
        since
      );
      for (const s of chunk) {
        if (subjects.length >= TIME_BASED_PER_PASS) break;
        if (!recent.has(s.conversationId)) subjects.push(s);
      }
    }
    if (subjects.length >= TIME_BASED_PER_PASS || rows.length < PAGE) break;
  }
  if (subjects.length === 0) return 0;

  // Only the rows this insert wrote come back: a chat another pass
  // claimed in the meantime is left to that pass.
  const { data: won, error: claimErr } = await db
    .from('automation_time_runs')
    .upsert(
      subjects.map((s) => ({
        automation_id: automation.id,
        account_id: automation.account_id,
        conversation_id: s.conversationId,
        occurrence_at: occurrence,
      })),
      {
        onConflict: 'automation_id,conversation_id,occurrence_at',
        ignoreDuplicates: true,
      }
    )
    .select('conversation_id');
  if (claimErr) throw new Error(`claim: ${claimErr.message}`);
  const mine = new Set(
    ((won ?? []) as { conversation_id: string }[]).map((r) => r.conversation_id)
  );

  let started = 0;
  for (const s of subjects) {
    if (!mine.has(s.conversationId)) continue;
    await runAutomationForSubject({
      automation,
      contactId: s.contactId,
      conversationId: s.conversationId,
      salesChat: salesChatOnce(supabaseAdmin, {
        conversationId: s.conversationId,
        inboundChannelId: null,
      }),
    });
    started += 1;
  }

  // The last pass of the grace window: say so when the cap left chats.
  if (
    subjects.length >= TIME_BASED_PER_PASS &&
    new Date(occurrence).getTime() + TIME_BASED_GRACE_MS - now.getTime() <=
      60_000
  ) {
    const last = subjects[subjects.length - 1].conversationId;
    const { count } = await taggedChats(automation, last)
      .order('id', { ascending: true })
      .range(0, 0);
    if (count) {
      console.warn(
        `[automations] time-based: ${automation.id} left ${count} chats unstarted when its grace window ended`
      );
    }
  }
  return started;
}
