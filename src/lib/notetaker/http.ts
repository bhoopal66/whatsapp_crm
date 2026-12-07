/**
 * Shared answers for the note-taker routes: the `{ error, code }` shape of
 * the internal API, the words for each code, and the columns a list row
 * carries (no transcript: that is read one session at a time).
 */
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';

import { NotetakerError } from './sessions';
import { VexaError } from './vexa';

export const LIST_COLUMNS =
  'id, requested_by, native_meeting_id, title, contact_id, status, status_detail, notes_status, notes_error, created_at, updated_at, ended_at';

const WORDS: Record<string, string> = {
  not_set_up: 'The note taker is not set up. An admin connects it in Settings.',
  already_there: 'A note taker is already in this meeting.',
  already_taken:
    'A note taker is already in this meeting. The person who sent it, or an admin, has the notes.',
  vexa_unauthorized: 'The note-taker server refused its key.',
  vexa_unreachable: 'The note-taker server could not be reached.',
  vexa_no_transcription: 'The note-taker server has no transcription set up.',
  vexa_failed: 'The note-taker server could not do that.',
};

export function notetakerError(err: unknown): NextResponse {
  if (err instanceof NotetakerError) {
    return NextResponse.json(
      { error: WORDS[err.code] ?? 'Could not do that', code: err.code },
      { status: err.status }
    );
  }
  if (err instanceof VexaError) {
    const code = `vexa_${err.code === 'unauthorized' || err.code === 'unreachable' || err.code === 'no_transcription' ? err.code : 'failed'}`;
    return NextResponse.json({ error: WORDS[code], code }, { status: 502 });
  }
  return toErrorResponse(err);
}

export const badRequest = (code: string, error: string) =>
  NextResponse.json({ error, code }, { status: 400 });
