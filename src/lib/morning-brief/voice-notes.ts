/**
 * Customer voice notes as text (453, bhoopal 2026-12-18): the morning
 * brief's summary and the AI draft read what a customer said, not only
 * "[sent a voice note]".
 *
 * Only the operator's own speech service is used (`CALL_TRANSCRIBE_URL`,
 * docs/call-transcripts.md), and only while it is on their own network
 * (`staysInHouse`): the audio never goes to another company. Only audio
 * kept in our own `chat-media` bucket of the same workspace is read
 * (`parseOwnObjectUrl`), never a gateway's link. A transcript is kept in
 * `voice_note_transcripts` (service role only) and reused; a failure is
 * tried again by a later read, three times at most.
 *
 * The caller has already read the rows as someone allowed to see them
 * (the brief's own rule, or the person's RLS read in the draft route).
 * Never throws, never logs the audio or the words. Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { DraftMessageRow } from '@/lib/ai/draft-prompt';
import { parseOwnObjectUrl } from '@/lib/media/own-object';
import { fetchOwnObject } from '@/lib/media/own-object-server';
import {
  readTranscribeConfig,
  staysInHouse,
  transcribeAudio,
  TRANSCRIBE_MAX_BYTES,
  type TranscribeConfig,
} from '@/lib/pbx/transcribe';

export interface VoiceRow extends DraftMessageRow {
  id: string;
  media_url?: string | null;
}

/** New transcriptions per call: a draft waits for them. */
export const VOICE_NEW_PER_CALL = 3;
/** One voice note's time with the speech service. */
export const VOICE_TIMEOUT_MS = 25_000;
/** Tries before a voice note is left as it is. */
export const VOICE_MAX_ATTEMPTS = 3;
/** Kept per note; the model reads a chat, not a speech. */
export const VOICE_TEXT_MAX = 4_000;

export interface VoiceDeps {
  config: () => TranscribeConfig | null;
  fetchAudio: (url: string, accountId: string) => Promise<Uint8Array | null>;
  transcribe: typeof transcribeAudio;
}

/** The service, only while it is on the operator's own network. */
export function inHouseConfig(
  env: Record<string, string | undefined>
): TranscribeConfig | null {
  const cfg = readTranscribeConfig(env);
  return cfg && cfg.destination === 'own' && staysInHouse(cfg) ? cfg : null;
}

/**
 * The body, read as a stream: null (and the rest left unread) once it
 * passes `max` bytes, also when no content-length was sent.
 */
async function readCapped(
  res: Response,
  max: number
): Promise<Uint8Array | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  return bytes;
}

export async function readOwnAudio(
  url: string,
  accountId: string
): Promise<Uint8Array | null> {
  const ref = parseOwnObjectUrl(url);
  if (!ref || ref.bucket !== 'chat-media' || ref.accountId !== accountId)
    return null;
  const res = await fetchOwnObject(ref, {
    signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const size = Number(res.headers.get('content-length') ?? '0');
  if (size > TRANSCRIBE_MAX_BYTES) return null;
  return readCapped(res, TRANSCRIBE_MAX_BYTES);
}

const defaultDeps: VoiceDeps = {
  config: () => inHouseConfig(process.env),
  fetchAudio: readOwnAudio,
  transcribe: transcribeAudio,
};

function fileNameOf(url: string): string {
  const last = url.split('/').pop() ?? '';
  return /\.(ogg|oga|opus|mp3|m4a|wav|webm)$/i.test(last)
    ? last
    : 'voice-note.ogg';
}

/** The rows with each customer voice note's words as its text. Pure. */
export function withVoiceText<T extends VoiceRow>(
  rows: readonly T[],
  texts: ReadonlyMap<string, string>
): T[] {
  return rows.map((r) => {
    const said = texts.get(r.id);
    if (!said || r.content_type !== 'audio') return r;
    const caption = (r.content_text ?? '').trim();
    const words = `said: "${said.slice(0, VOICE_TEXT_MAX)}"`;
    return { ...r, content_text: caption ? `${caption} ${words}` : words };
  });
}

/**
 * The words of the customer voice notes among `rows`: kept ones, plus up
 * to VOICE_NEW_PER_CALL new ones (newest first). An empty map when the
 * speech service is not set up or anything fails.
 */
export async function voiceNoteTexts(
  admin: SupabaseClient,
  input: {
    accountId: string;
    conversationId: string;
    rows: readonly VoiceRow[];
    /** New transcriptions allowed; default VOICE_NEW_PER_CALL. */
    maxNew?: number;
  },
  deps: VoiceDeps = defaultDeps
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const voice = input.rows.filter(
    (r) => r.content_type === 'audio' && r.sender_type === 'customer' && r.id
  );
  if (voice.length === 0) return out;
  try {
    const { data, error } = await admin
      .from('voice_note_transcripts')
      .select('message_id, status, text, attempts')
      .in(
        'message_id',
        voice.map((r) => r.id)
      );
    if (error) return out;
    const kept = new Map(
      (data ?? []).map((t) => [
        t.message_id as string,
        t as { status: string; text: string | null; attempts: number },
      ])
    );
    for (const [id, t] of kept)
      if (t.status === 'done' && t.text) out.set(id, t.text);

    const cfg = deps.config();
    if (!cfg) return out;
    const todo = [...voice]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .filter((r) => {
        const t = kept.get(r.id);
        return !t || (t.status === 'failed' && t.attempts < VOICE_MAX_ATTEMPTS);
      })
      .slice(0, Math.max(0, input.maxNew ?? VOICE_NEW_PER_CALL));

    for (const r of todo) {
      const before = kept.get(r.id)?.attempts ?? 0;
      let row: {
        status: 'done' | 'failed';
        text: string | null;
        language: string | null;
        error: string | null;
        attempts: number;
      };
      const audio = r.media_url
        ? await deps.fetchAudio(r.media_url, input.accountId).catch(() => null)
        : null;
      if (!audio) {
        // Not in our own bucket, or unreadable: nothing to try again.
        row = {
          status: 'failed',
          text: null,
          language: null,
          error: 'no_audio',
          attempts: VOICE_MAX_ATTEMPTS,
        };
      } else {
        const res = await deps.transcribe(
          cfg,
          audio,
          fileNameOf(r.media_url!),
          {
            timeoutMs: VOICE_TIMEOUT_MS,
          }
        );
        row = res.ok
          ? {
              status: 'done',
              text: res.text.slice(0, VOICE_TEXT_MAX),
              language: res.language?.slice(0, 16) ?? null,
              error: null,
              attempts: before + 1,
            }
          : {
              status: 'failed',
              text: null,
              language: null,
              error: res.code.slice(0, 40),
              attempts: res.retry ? before + 1 : VOICE_MAX_ATTEMPTS,
            };
      }
      const { error: saveError } = await admin
        .from('voice_note_transcripts')
        .upsert(
          {
            message_id: r.id,
            account_id: input.accountId,
            conversation_id: input.conversationId,
            ...row,
            attempts: Math.min(row.attempts, 10),
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'message_id' }
        );
      if (saveError)
        console.error('[voice-notes] could not keep a transcript', r.id);
      if (row.status === 'done' && row.text) out.set(r.id, row.text);
    }
  } catch {
    // Fails open to "[sent a voice note]": the brief and the draft go on.
  }
  return out;
}
