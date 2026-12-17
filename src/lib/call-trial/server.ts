/**
 * The call analysis trial's reads and starts (docs/call-trial.md), on the
 * service role: every caller is a route that has required an admin of the
 * workspace `accountId` is the active one of.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  readStoredCoaching,
  readStoredInsights,
} from '@/lib/call-analysis/report';

import { readLines } from './lines';
import { loadTrialRows } from './rows';
import { loadTrialKey } from './settings';
import {
  FINAL_ERRORS,
  MAX_TALK_SECONDS,
  MIN_TALK_SECONDS,
  TRIAL_MAX_CALLS,
  VOLUME_DAYS,
  type TrialOverview,
  type TrialPerson,
  type TrialPreview,
  type TrialWords,
  type Verdict,
} from './types';

interface VolumeRow {
  user_id: string | null;
  calls: number;
  seconds: number;
}

/** The page's first read: the key's state, who has calls, and the rows. */
export async function loadTrialOverview(
  db: SupabaseClient,
  accountId: string
): Promise<TrialOverview> {
  const [key, rows, volume, profiles] = await Promise.all([
    loadTrialKey(db, accountId),
    loadTrialRows(db, accountId),
    db.rpc('call_trial_volume', {
      p_account: accountId,
      p_days: VOLUME_DAYS,
      p_min_seconds: MIN_TALK_SECONDS,
    }),
    db
      .from('profiles')
      .select('user_id, full_name, deactivated_at')
      .eq('account_id', accountId),
  ]);
  if (volume.error) throw volume.error;
  if (profiles.error) throw profiles.error;
  const members = new Map(
    (
      (profiles.data ?? []) as {
        user_id: string;
        full_name: string | null;
        deactivated_at: string | null;
      }[]
    ).map((p) => [p.user_id, p])
  );
  const counted = ((volume.data ?? []) as VolumeRow[]).map((v) => ({
    ...v,
    calls: Number(v.calls),
    seconds: Number(v.seconds),
  }));
  const person = (id: string): TrialPerson => {
    const p = members.get(id);
    const v = counted.find((x) => x.user_id === id);
    return {
      id,
      name: p?.full_name?.trim() ?? '',
      calls: v?.calls ?? 0,
      seconds: v?.seconds ?? 0,
      left: !p || p.deactivated_at !== null,
    };
  };
  const ids = new Set([
    ...counted.flatMap((v) => (v.user_id ? [v.user_id] : [])),
    ...rows.map((r) => r.userId),
  ]);
  return {
    key: { saved: key.key !== null, savedAt: key.savedAt },
    people: [...ids]
      .map(person)
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
    volume: {
      days: VOLUME_DAYS,
      minSeconds: MIN_TALK_SECONDS,
      calls: counted.reduce((n, v) => n + v.calls, 0),
      seconds: counted.reduce((n, v) => n + v.seconds, 0),
    },
    rows,
  };
}

interface Candidate {
  call_id: string;
  user_id: string;
  talk_seconds: number;
}

async function candidates(
  db: SupabaseClient,
  accountId: string,
  users: readonly string[],
  each: number
): Promise<Candidate[]> {
  const { data, error } = await db.rpc('call_trial_candidates', {
    p_account: accountId,
    p_users: users,
    p_each: each,
    p_min_seconds: MIN_TALK_SECONDS,
    p_max_seconds: MAX_TALK_SECONDS,
  });
  if (error) throw error;
  return (data as Candidate[] | null) ?? [];
}

/** What a start would take: the estimate is shown before anything is sent. */
export async function previewTrial(
  db: SupabaseClient,
  accountId: string,
  users: readonly string[],
  each: number
): Promise<TrialPreview> {
  const found = await candidates(db, accountId, users, each);
  const total = (list: readonly Candidate[]) =>
    list.reduce((n, c) => n + c.talk_seconds, 0);
  return {
    calls: found.length,
    seconds: total(found),
    perPerson: users.map((id) => {
      const own = found.filter((c) => c.user_id === id);
      return { id, calls: own.length, seconds: total(own) };
    }),
  };
}

/** Puts the calls in line. Nothing is sent: the steps do that. Answers how
 *  many were added, or 'full' when the trial holds its most. */
export async function queueTrial(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  users: readonly string[],
  each: number
): Promise<number | 'full'> {
  const [{ count, error: countError }, found] = await Promise.all([
    db
      .from('call_trial_calls')
      .select('call_id', { count: 'exact', head: true })
      .eq('account_id', accountId),
    candidates(db, accountId, users, each),
  ]);
  if (countError) throw countError;
  if ((count ?? 0) + found.length > TRIAL_MAX_CALLS) return 'full';
  if (found.length === 0) return 0;
  const { data, error } = await db
    .from('call_trial_calls')
    .upsert(
      found.map((c) => ({
        call_id: c.call_id,
        account_id: accountId,
        user_id: c.user_id,
        added_by: userId,
      })),
      { onConflict: 'call_id', ignoreDuplicates: true }
    )
    .select('call_id');
  if (error) throw error;
  return data?.length ?? 0;
}

/** Takes the calls nothing was done for yet out of the line. */
export async function clearWaiting(
  db: SupabaseClient,
  accountId: string
): Promise<number> {
  const { data, error } = await db
    .from('call_trial_calls')
    .delete()
    .eq('account_id', accountId)
    .eq('status', 'queued')
    .select('call_id');
  if (error) throw error;
  return data?.length ?? 0;
}

/** Puts the failed calls back in line, where they had got to. */
export async function retryFailed(
  db: SupabaseClient,
  accountId: string
): Promise<number> {
  const back = (status: 'queued' | 'transcribed') => {
    const q = db
      .from('call_trial_calls')
      .update({ status, attempts: 0, next_try_at: null, finished_at: null })
      .eq('account_id', accountId)
      .eq('status', 'failed')
      .is('words_erased_at', null)
      .not('error', 'in', `(${FINAL_ERRORS.join(',')})`);
    return (
      status === 'queued' ? q.is('lines', null) : q.not('lines', 'is', null)
    ).select('call_id');
  };
  const [a, b] = [await back('transcribed'), await back('queued')];
  if (a.error) throw a.error;
  if (b.error) throw b.error;
  return (a.data?.length ?? 0) + (b.data?.length ?? 0);
}

/** Whether the workspace's trial holds words for the call. */
export async function hasTrialWords(
  db: SupabaseClient,
  accountId: string,
  callId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('call_trial_calls')
    .select('call_id')
    .eq('call_id', callId)
    .eq('account_id', accountId)
    .not('lines', 'is', null)
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}

/** The call's words. Only AFTER the `transcript` access-log row. */
export async function readTrialWords(
  db: SupabaseClient,
  accountId: string,
  callId: string
): Promise<TrialWords | null> {
  const { data, error } = await db
    .from('call_trial_calls')
    .select('lines, insights, coaching, agent_speaker')
    .eq('call_id', callId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  const row = data as {
    lines: unknown;
    insights: unknown;
    coaching: unknown;
    agent_speaker: number | null;
  } | null;
  const lines = readLines(row?.lines);
  if (!row || lines.length === 0) return null;
  return {
    lines,
    teamSpeaker: row.agent_speaker,
    insights: readStoredInsights(row.insights),
    coaching: readStoredCoaching(row.coaching),
  };
}

/** What the admin says of the text; null takes it back. False: no such
 *  call with a text in the trial. */
export async function saveVerdict(
  db: SupabaseClient,
  accountId: string,
  callId: string,
  userId: string,
  verdict: Verdict | null
): Promise<boolean> {
  const { data, error } = await db
    .from('call_trial_calls')
    .update({
      verdict,
      verdict_by: verdict ? userId : null,
      verdict_at: verdict ? new Date().toISOString() : null,
    })
    .eq('call_id', callId)
    .eq('account_id', accountId)
    .not('audio_seconds', 'is', null)
    .select('call_id')
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}
