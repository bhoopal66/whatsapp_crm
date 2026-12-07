/**
 * A note-taker session's life, on the service role (routes check the
 * caller and the ACTIVE account first):
 *
 *   start    insert the row (the one-live-bot index refuses a second
 *            bot on the same meeting code), then ask Vexa for a bot
 *   refresh  read Vexa's transcript and status; once the meeting is
 *            over, write the notes (claimed once: notes_status
 *            'pending' by a conditional update)
 *   stop     take the bot out; the next refresh finishes the session
 *
 * Every Vexa or AI failure lands on the row (status_detail / notes_error
 * hold a short code, never a key or a body). `refreshLiveSessions` is the
 * background job's entry (the automations cron).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAiConfig } from '@/lib/ai/config';
import { AiError, type AiConfig } from '@/lib/ai/types';
import { logAiUsage } from '@/lib/ai/usage';

import { notesToJson, writeMeetingNotes } from './notes';
import {
  isReady,
  loadNotetakerSettings,
  type NotetakerSettings,
} from './settings';
import { isLive, LIVE_STATUSES, type SessionStatus } from './status';
import type { TranscriptSegment } from './transcript';
import {
  getTranscript,
  sendBot,
  stopBot,
  VexaError,
  type VexaServer,
} from './vexa';

export const SESSION_COLUMNS =
  'id, account_id, requested_by, platform, native_meeting_id, title, contact_id, vexa_meeting_id, status, status_detail, transcript, notes, notes_status, notes_error, created_at, updated_at, ended_at';

export interface SessionRow {
  id: string;
  account_id: string;
  requested_by: string | null;
  platform: 'google_meet';
  native_meeting_id: string;
  title: string | null;
  contact_id: string | null;
  vexa_meeting_id: number | null;
  status: SessionStatus;
  status_detail: string | null;
  transcript: TranscriptSegment[] | null;
  notes: Record<string, unknown> | null;
  notes_status: 'none' | 'pending' | 'ready' | 'empty' | 'failed';
  notes_error: string | null;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

/** Why a session could not start, for the route to word. */
export class NotetakerError extends Error {
  override readonly name = 'NotetakerError';
  constructor(
    readonly code:
      | 'not_set_up'
      | 'already_there'
      | 'already_taken'
      | 'vexa_unauthorized'
      | 'vexa_unreachable'
      | 'vexa_no_transcription'
      | 'vexa_failed',
    readonly status: number
  ) {
    super(code);
  }
}

export interface NotetakerDeps {
  admin: SupabaseClient;
  fetchImpl?: typeof fetch;
  /** The workspace's AI for the notes; null = none set up. */
  aiConfig?: (accountId: string) => Promise<AiConfig | null>;
  writeNotes?: typeof writeMeetingNotes;
  now?: () => Date;
}

const server = (
  s: NotetakerSettings & { vexaUrl: string; apiKey: string }
): VexaServer => ({
  baseUrl: s.vexaUrl,
  apiKey: s.apiKey,
});

function vexaFailure(err: unknown): NotetakerError {
  if (err instanceof VexaError) {
    if (err.code === 'unauthorized')
      return new NotetakerError('vexa_unauthorized', 502);
    if (err.code === 'unreachable')
      return new NotetakerError('vexa_unreachable', 502);
    if (err.code === 'no_transcription')
      return new NotetakerError('vexa_no_transcription', 502);
  }
  return new NotetakerError('vexa_failed', 502);
}

const iso = (deps: NotetakerDeps) => (deps.now?.() ?? new Date()).toISOString();

/**
 * `status_detail` of a first-time sender's row until Vexa has answered
 * its start. While it is there nothing says the bot in that meeting is
 * this sender's, so the row is never read (or stopped) by its meeting
 * code: a start that died half-way, or a refusal that could not be
 * written, must not turn into a way to read someone else's meeting.
 */
const SENDING = 'sending';
/** A start answers within seconds; past this the row was abandoned. */
const SENDING_GRACE_MS = 60_000;

/**
 * A row still marked `sending`: left alone while its start may be
 * running, ended as `interrupted` after that. An interrupted row does not
 * count as an earlier try (sentHereBefore).
 */
async function settleSending(
  deps: NotetakerDeps,
  row: SessionRow
): Promise<SessionRow> {
  const age =
    (deps.now?.() ?? new Date()).getTime() - Date.parse(row.created_at);
  if (age < SENDING_GRACE_MS) return row;
  const patch = {
    status: 'failed' as const,
    status_detail: 'interrupted',
    ended_at: iso(deps),
  };
  await update(deps, row.id, patch);
  return { ...row, ...patch };
}

async function update(
  deps: NotetakerDeps,
  id: string,
  patch: Record<string, unknown>
): Promise<void> {
  const { error } = await deps.admin
    .from('notetaker_sessions')
    .update({ ...patch, updated_at: iso(deps) })
    .eq('id', id);
  if (error) throw error;
}

/** Sends a bot to the meeting `code`; the new session row. */
export async function startSession(
  deps: NotetakerDeps,
  args: {
    accountId: string;
    userId: string;
    code: string;
    title: string | null;
    contactId: string | null;
  }
): Promise<SessionRow> {
  const settings = await loadNotetakerSettings(deps.admin, args.accountId);
  if (!isReady(settings)) throw new NotetakerError('not_set_up', 409);

  // Asked before the row exists and kept on it (SENDING): only a sender
  // who asked for a bot in this meeting before may take over one that is
  // already there, and only such a row is ever read by its meeting code
  // without Vexa's own id.
  const retry = await sentHereBefore(deps, args);

  const { data, error } = await deps.admin
    .from('notetaker_sessions')
    .insert({
      account_id: args.accountId,
      requested_by: args.userId,
      native_meeting_id: args.code,
      title: args.title,
      contact_id: args.contactId,
      status_detail: retry ? null : SENDING,
    })
    .select(SESSION_COLUMNS)
    .single();
  if (error) {
    if ((error as { code?: string }).code === '23505')
      throw new NotetakerError('already_there', 409);
    throw error;
  }
  const row = data as SessionRow;

  try {
    const sent = await sendBot(
      server(settings),
      { code: args.code, botName: settings.botName },
      deps.fetchImpl
    );
    const patch = {
      vexa_meeting_id: sent.vexaMeetingId,
      status: sent.status && isLive(sent.status) ? sent.status : 'requested',
      // Vexa took this request: the bot is this sender's.
      status_detail: null,
    };
    await update(deps, row.id, patch);
    return { ...row, ...patch } as SessionRow;
  } catch (err) {
    // A bot of ours is in the meeting already. Kept only when this sender
    // asked for one there before (a first try that timed out although Vexa
    // sent the bot): refresh then finds its transcript by the code. Anyone
    // else would read another person's meeting, so theirs ends here.
    if (err instanceof VexaError && err.code === 'already_there') {
      if (retry) {
        await update(deps, row.id, {
          status: 'joining',
          status_detail: 'already_there',
        });
        return { ...row, status: 'joining', status_detail: 'already_there' };
      }
      await update(deps, row.id, {
        status: 'failed',
        status_detail: 'already_there',
        ended_at: iso(deps),
      }).catch(() => {});
      throw new NotetakerError('already_taken', 409);
    }
    const failure = vexaFailure(err);
    await update(deps, row.id, {
      status: 'failed',
      status_detail: failure.code,
      ended_at: iso(deps),
    }).catch(() => {});
    throw failure;
  }
}

/**
 * Whether the same person, in the same workspace, asked for a bot in this
 * meeting (same code) within the give-up window. A session refused for a
 * bot already there does not count, or a second press would adopt what
 * the first was refused; nor does one whose start never answered
 * (`sending`, `interrupted`): nothing says Vexa took it.
 */
async function sentHereBefore(
  deps: NotetakerDeps,
  args: { accountId: string; userId: string; code: string }
): Promise<boolean> {
  const since = new Date(
    (deps.now?.() ?? new Date()).getTime() - LIVE_GIVE_UP_MS
  ).toISOString();
  const { data, error } = await deps.admin
    .from('notetaker_sessions')
    .select('id, status, status_detail')
    .eq('account_id', args.accountId)
    .eq('requested_by', args.userId)
    .eq('native_meeting_id', args.code)
    .gte('created_at', since)
    .limit(20);
  if (error) throw error;
  return ((data ?? []) as Pick<SessionRow, 'status' | 'status_detail'>[]).some(
    (r) =>
      r.status_detail !== SENDING &&
      !(
        r.status === 'failed' &&
        (r.status_detail === 'already_there' ||
          r.status_detail === 'interrupted')
      )
  );
}

/** Takes the bot out of the meeting. */
export async function stopSession(
  deps: NotetakerDeps,
  row: SessionRow
): Promise<SessionRow> {
  if (!isLive(row.status)) return row;
  // Stopping goes by the meeting code: never for a row that is not known
  // to be this sender's bot.
  if (row.status_detail === SENDING) return settleSending(deps, row);
  const settings = await loadNotetakerSettings(deps.admin, row.account_id);
  if (!isReady(settings)) throw new NotetakerError('not_set_up', 409);
  try {
    await stopBot(
      server(settings),
      { code: row.native_meeting_id },
      deps.fetchImpl
    );
  } catch (err) {
    throw vexaFailure(err);
  }
  await update(deps, row.id, { status: 'stopping' });
  return { ...row, status: 'stopping' };
}

/** Reads the transcript and status; writes the notes once it is over. */
export async function refreshSession(
  deps: NotetakerDeps,
  row: SessionRow,
  settings?: NotetakerSettings
): Promise<SessionRow> {
  if (row.status_detail === SENDING) return settleSending(deps, row);
  let current = row;
  const s =
    settings ?? (await loadNotetakerSettings(deps.admin, row.account_id));
  if (isLive(row.status) || (row.status === 'completed' && !row.transcript)) {
    if (!isReady(s)) return row;
    try {
      const t = await getTranscript(
        server(s),
        { code: row.native_meeting_id, vexaMeetingId: row.vexa_meeting_id },
        deps.fetchImpl
      );
      const status = t.status ?? row.status;
      const patch: Record<string, unknown> = {
        status,
        vexa_meeting_id: t.vexaMeetingId,
        status_detail: null,
      };
      if (t.segments.length > 0) patch.transcript = t.segments;
      if (!isLive(status) && !row.ended_at) patch.ended_at = iso(deps);
      await update(deps, row.id, patch);
      current = { ...row, ...patch } as SessionRow;
    } catch (err) {
      const code =
        err instanceof VexaError ? `vexa_${err.code}` : 'vexa_failed';
      await update(deps, row.id, { status_detail: code });
      return { ...row, status_detail: code };
    }
  }
  if (
    current.status === 'completed' &&
    (current.notes_status === 'none' || current.notes_status === 'failed')
  ) {
    return writeNotesFor(deps, current);
  }
  return current;
}

/** Writes the notes, claimed once by a conditional update. */
export async function writeNotesFor(
  deps: NotetakerDeps,
  row: SessionRow
): Promise<SessionRow> {
  const segments = row.transcript ?? [];
  if (segments.length === 0) {
    await update(deps, row.id, { notes_status: 'empty', notes_error: null });
    return { ...row, notes_status: 'empty', notes_error: null };
  }
  const { data: claimed, error } = await deps.admin
    .from('notetaker_sessions')
    .update({
      notes_status: 'pending',
      notes_error: null,
      updated_at: iso(deps),
    })
    .eq('id', row.id)
    .in('notes_status', ['none', 'failed'])
    .select('id');
  if (error) throw error;
  if (!claimed || claimed.length === 0) return row;

  const fail = async (code: string) => {
    await update(deps, row.id, { notes_status: 'failed', notes_error: code });
    return { ...row, notes_status: 'failed' as const, notes_error: code };
  };
  const config = await (deps.aiConfig ?? ((a) => loadAiConfig(deps.admin, a)))(
    row.account_id
  ).catch(() => null);
  if (!config) return fail('ai_not_set_up');
  const write = deps.writeNotes ?? writeMeetingNotes;
  try {
    const out = await write({ config, title: row.title, segments });
    await logAiUsage(deps.admin, {
      accountId: row.account_id,
      conversationId: null,
      mode: 'meeting_notes',
      provider: config.provider,
      model: out.model,
      usage: out.usage,
    });
    const notes = notesToJson(out.notes);
    await update(deps, row.id, {
      notes,
      notes_status: 'ready',
      notes_error: null,
    });
    return { ...row, notes, notes_status: 'ready', notes_error: null };
  } catch (err) {
    return fail(err instanceof AiError ? err.code.slice(0, 60) : 'ai_failed');
  }
}

/** A live session this long without news is given up. */
export const LIVE_GIVE_UP_MS = 6 * 3_600_000;
/** A notes claim this old was left by a run that died. */
export const STALE_PENDING_MS = 15 * 60_000;
export const REFRESH_BATCH = 10;

/**
 * The background job: every live session (and stale notes claims),
 * oldest first, a batch at a time. Never throws; returns what it did.
 */
export async function refreshLiveSessions(
  deps: NotetakerDeps
): Promise<{ checked: number; finished: number; failed: number }> {
  const out = { checked: 0, finished: 0, failed: 0 };
  const now = deps.now?.() ?? new Date();
  const staleBefore = new Date(now.getTime() - STALE_PENDING_MS).toISOString();
  const { data, error } = await deps.admin
    .from('notetaker_sessions')
    .select(SESSION_COLUMNS)
    .or(
      `status.in.(${[...LIVE_STATUSES].join(',')}),and(notes_status.eq.pending,updated_at.lt.${staleBefore})`
    )
    .order('updated_at', { ascending: true })
    .limit(REFRESH_BATCH);
  if (error) {
    console.error('[notetaker] live sessions read failed', error.code ?? '-');
    return out;
  }
  const settingsOf = new Map<string, NotetakerSettings>();
  for (const row of (data ?? []) as SessionRow[]) {
    out.checked += 1;
    try {
      if (row.notes_status === 'pending' && !isLive(row.status)) {
        // A run that died mid-notes: free the claim and write them again.
        // Freed by a conditional update, like the claim itself, so two runs
        // (or one that read the row before another freed it) never both
        // call the AI.
        const { data: freed, error: freeError } = await deps.admin
          .from('notetaker_sessions')
          .update({
            notes_status: 'failed',
            notes_error: 'interrupted',
            updated_at: now.toISOString(),
          })
          .eq('id', row.id)
          .eq('notes_status', 'pending')
          .lt('updated_at', staleBefore)
          .select('id');
        if (freeError) throw freeError;
        if (freed && freed.length > 0) {
          await writeNotesFor(deps, { ...row, notes_status: 'failed' });
        }
        continue;
      }
      if (now.getTime() - Date.parse(row.created_at) > LIVE_GIVE_UP_MS) {
        await update(deps, row.id, {
          status: 'failed',
          status_detail: 'timed_out',
          ended_at: now.toISOString(),
        });
        out.failed += 1;
        continue;
      }
      let s = settingsOf.get(row.account_id);
      if (!s) {
        s = await loadNotetakerSettings(deps.admin, row.account_id);
        settingsOf.set(row.account_id, s);
      }
      const next = await refreshSession(deps, row, s);
      if (!isLive(next.status)) out.finished += 1;
    } catch (err) {
      out.failed += 1;
      console.error(
        '[notetaker] refresh failed',
        err instanceof Error ? err.name : 'unknown'
      );
    }
  }
  return out;
}
