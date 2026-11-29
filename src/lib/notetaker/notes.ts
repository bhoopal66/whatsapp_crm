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

import { transcriptText, type TranscriptSegment } from './transcript';

export interface ActionItem {
  task: string;
  owner: string | null;
  due: string | null;
}

export interface MeetingNotes {
  summary: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: ActionItem[];
}

export const NOTES_MAX_OUTPUT_TOKENS = 1_500;
const MAX_ITEMS = 20;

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

const text = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

const list = (v: unknown): string[] =>
  Array.isArray(v)
    ? v
        .map((x) => text(x, 500))
        .filter((x): x is string => x !== null)
        .slice(0, MAX_ITEMS)
    : [];

/** The model's answer as notes; null when it holds nothing usable. */
export function parseNotes(raw: string): MeetingNotes | null {
  const trimmed = raw.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data: unknown;
  try {
    data = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const o = data as Record<string, unknown>;
  const actionItems: ActionItem[] = Array.isArray(o.action_items)
    ? o.action_items
        .map((a): ActionItem | null => {
          if (!a || typeof a !== 'object') return null;
          const r = a as Record<string, unknown>;
          const task = text(r.task, 500);
          return task
            ? { task, owner: text(r.owner, 100), due: text(r.due, 50) }
            : null;
        })
        .filter((a): a is ActionItem => a !== null)
        .slice(0, MAX_ITEMS)
    : [];
  const notes: MeetingNotes = {
    summary: text(o.summary, 2000) ?? '',
    keyPoints: list(o.key_points),
    decisions: list(o.decisions),
    actionItems,
  };
  const empty =
    !notes.summary &&
    notes.keyPoints.length === 0 &&
    notes.decisions.length === 0 &&
    notes.actionItems.length === 0;
  return empty ? null : notes;
}

/** As stored in notetaker_sessions.notes (snake_case JSON). */
export function notesToJson(n: MeetingNotes) {
  return {
    summary: n.summary,
    key_points: n.keyPoints,
    decisions: n.decisions,
    action_items: n.actionItems,
  };
}

/** Back from notetaker_sessions.notes; null when it is not notes. */
export function notesFromJson(v: unknown): MeetingNotes | null {
  if (!v || typeof v !== 'object') return null;
  return parseNotes(JSON.stringify(v));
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
