/**
 * Trial rows between the database and the page: the columns a list may
 * carry (no words), and their reading. Server-only by use.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  TRIAL_MAX_CALLS,
  VERDICTS,
  type TrialRow,
  type TrialStatus,
  type Verdict,
} from './types';

/** Never `lines`, `insights` or `coaching`: those are opened one call at
 *  a time, after the access-log row. */
export const ROW_COLUMNS =
  'call_id, user_id, status, error, audio_seconds, speech_ms, speech_cost_usd, language, speakers, word_count, analysis_ms, analysis_cost_usd, agent_score, words_erased_at, verdict, call:calls!call_trial_calls_call_fkey(started_at, direction, talk_seconds, contact:contacts!calls_contact_fkey(name))';

interface DbRow {
  call_id: string;
  user_id: string;
  status: TrialStatus;
  error: string | null;
  audio_seconds: number | string | null;
  speech_ms: number | null;
  speech_cost_usd: number | string;
  language: string | null;
  speakers: number | null;
  word_count: number | null;
  analysis_ms: number | null;
  analysis_cost_usd: number | string;
  agent_score: number | null;
  words_erased_at: string | null;
  verdict: string | null;
  call: {
    started_at: string;
    direction: string;
    talk_seconds: number | null;
    contact: { name: string | null } | null;
  } | null;
}

export function toTrialRow(raw: unknown): TrialRow {
  const r = raw as DbRow;
  return {
    callId: r.call_id,
    userId: r.user_id,
    status: r.status,
    error: r.error,
    startedAt: r.call?.started_at ?? null,
    direction: r.call?.direction ?? null,
    talkSeconds: r.call?.talk_seconds ?? null,
    customer: r.call?.contact?.name?.trim() || null,
    audioSeconds: r.audio_seconds === null ? null : Number(r.audio_seconds),
    speechMs: r.speech_ms,
    speechUsd: Number(r.speech_cost_usd),
    language: r.language,
    speakers: r.speakers,
    words: r.word_count,
    analysisMs: r.analysis_ms,
    analysisUsd: Number(r.analysis_cost_usd),
    score: r.agent_score,
    verdict: (VERDICTS as readonly (string | null)[]).includes(r.verdict)
      ? (r.verdict as Verdict)
      : null,
    wordsErased: r.words_erased_at !== null,
  };
}

/** Every call in the workspace's trial, newest call first. */
export async function loadTrialRows(
  db: SupabaseClient,
  accountId: string
): Promise<TrialRow[]> {
  const { data, error } = await db
    .from('call_trial_calls')
    .select(ROW_COLUMNS)
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .order('call_id')
    .limit(TRIAL_MAX_CALLS);
  if (error) throw error;
  return ((data as unknown[] | null) ?? [])
    .map(toTrialRow)
    .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
}
