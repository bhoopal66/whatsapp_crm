/**
 * The meeting's notes, written by the workspace's AI from the transcript:
 * a short summary, the key points, the decisions and the action items
 * with their owners. One provider call through `callProvider` (masked,
 * and asked of the AI transfer register under purpose `meeting_notes`).
 * The model answers JSON; anything it gets wrong is dropped, never
 * guessed, and an answer with nothing usable is an error.
 */
import { callProvider } from '@/lib/ai/provider-call';
import { assertComplete } from '@/lib/ai/providers/shared';
import { AiError, type AiConfig, type AiUsage } from '@/lib/ai/types';

import {
  NOTES_MAX_OUTPUT_TOKENS,
  parseNotes,
  type MeetingNotes,
} from './notes-format';
import { transcriptText, type TranscriptSegment } from './transcript';

export {
  NOTES_MAX_OUTPUT_TOKENS,
  notesFromJson,
  notesToJson,
  parseNotes,
  type ActionItem,
  type MeetingNotes,
} from './notes-format';

export function notesSystemPrompt(title: string | null): string {
  return [
    'You write meeting notes for a sales and banking team from a meeting transcript.',
    title ? `The meeting is called: ${title.slice(0, 200)}.` : '',
    'Answer with JSON only, no other text, in exactly this shape:',
    '{"summary": string, "key_points": string[], "decisions": string[], "action_items": [{"task": string, "owner": string|null, "due": string|null}]}',
    'summary: two to four plain sentences. key_points: the main things discussed.',
    'decisions: only what was clearly agreed. action_items: who will do what; owner is the person named in the meeting, else null; due only if a date or day was said, else null.',
    'Use only what the transcript says; never invent a name, number, date or promise. Write in the language most of the meeting was in.',
    'Some details are masked (like [PHONE]); keep the mask as it is.',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Writes the notes; throws AiError when they cannot be written. */
export async function writeMeetingNotes(args: {
  config: AiConfig;
  title: string | null;
  segments: readonly TranscriptSegment[];
  timeoutMs?: number;
}): Promise<{ notes: MeetingNotes; model: string; usage: AiUsage | null }> {
  const model = args.config.model;
  const result = await callProvider({
    config: args.config,
    purpose: 'meeting_notes',
    model,
    systemPrompt: notesSystemPrompt(args.title),
    messages: [{ role: 'user', content: transcriptText(args.segments) }],
    timeoutMs: args.timeoutMs,
    maxTokens: NOTES_MAX_OUTPUT_TOKENS,
  });
  assertComplete(result);
  const notes = parseNotes(result.text);
  if (!notes) {
    throw new AiError('The AI did not return usable meeting notes.', {
      code: 'notes_unusable',
      status: 502,
      usage: result.usage,
    });
  }
  return { notes, model, usage: result.usage };
}
