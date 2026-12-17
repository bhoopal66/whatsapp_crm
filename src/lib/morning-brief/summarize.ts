/**
 * The morning brief's AI step (452): one call per brief that writes, for
 * each of the most urgent chats, one sentence on where it stands and one
 * next step. The rules have already decided the priorities; nothing the
 * model answers changes them.
 *
 * Only message text goes out, never a note (241 keeps notes out of every
 * AI context), a phone number or a database id: each chat is `c1`, `c2`,
 * … in the prompt. `generateReply` → `callProvider` masks the text and
 * asks `assertAiTransfer` with purpose `morning_brief`. Fails closed: any
 * error leaves every item without a summary, and the brief goes out with
 * the rules' lines.
 */
import {
  draftTranscript,
  neutralizeTags,
  type DraftMessageRow,
} from '@/lib/ai/draft-prompt';
import type { ChatMessage } from '@/lib/ai/types';

import { BRIEF_RULES, type BriefChatItem, type BriefItem } from './types';

export const BRIEF_PURPOSE = 'morning_brief';
export const BRIEF_USAGE_MODE = 'morning_brief' as const;
/** Clipped, by code point. */
export const SUMMARY_MAX_CHARS = 240;
export const NEXT_MAX_CHARS = 160;

export const BRIEF_SYSTEM_PROMPT = [
  'You prepare a morning brief for a member of staff of a company that',
  'arranges loans, cards and accounts with banks in the UAE. You get some',
  'of their customer chats from the last day, each in a <chat> block.',
  '',
  'For every chat write:',
  '- "summary": one short sentence on where things stand and what the',
  '  customer is waiting for, from what the chat says;',
  '- "next": the one next step the staff member should take today,',
  '  starting with a verb.',
  '',
  'Rules: use only what the chat says; never invent amounts, banks,',
  'dates or promises; no phone numbers, emails or ID numbers; if a',
  'customer sent a voice note, say that it needs to be listened to.',
  'Write in English even when the chat is in Arabic.',
  '',
  'Answer with one JSON object per line and nothing else:',
  '{"id": "c1", "summary": "...", "next": "..."}',
].join('\n');

export interface ChatForSummary {
  /** The prompt's own handle: c1, c2, … */
  ref: string;
  item: BriefChatItem;
  rows: DraftMessageRow[];
}

/** The chats the AI reads: chat items with any message, most urgent first. */
export function pickForSummary<T extends BriefItem>(
  items: readonly T[],
  rules = BRIEF_RULES
): BriefChatItem[] {
  return (
    items
      .filter((i): i is T & BriefChatItem => i.kind === 'chat')
      // A personal chat is the person's own number: never sent to a model.
      .filter((i) => !i.personal)
      .slice(0, rules.maxAiItems)
  );
}

/** The one user message: every chat's transcript in its own block. */
export function buildSummaryPrompt(
  chats: readonly ChatForSummary[]
): ChatMessage[] | null {
  const blocks = chats
    .map((c) => {
      const lines = draftTranscript(c.rows);
      if (lines.length === 0) return null;
      const name = c.item.name ? neutralizeTags(c.item.name) : 'unknown';
      return `<chat id="${c.ref}" customer="${name.replace(/"/g, "'")}">\n${lines.join('\n')}\n</chat>`;
    })
    .filter((b): b is string => b !== null);
  if (blocks.length === 0) return null;
  return [
    {
      role: 'user',
      content: `${blocks.length} chats, oldest message first in each:\n\n${blocks.join('\n\n')}`,
    },
  ];
}

const clip = (s: string, max: number) =>
  [...s.replace(/\s+/g, ' ').trim()].slice(0, max).join('');

/**
 * The model's lines, by ref. A line that is not a JSON object with a
 * known ref and some text is dropped; so is a second answer for one ref.
 */
export function parseSummaries(
  text: string,
  refs: ReadonlySet<string>
): Map<string, { summary: string; next: string | null }> {
  const out = new Map<string, { summary: string; next: string | null }>();
  for (const raw of text.split('\n')) {
    const line = raw
      .trim()
      .replace(/^```(?:json)?$/, '')
      .replace(/,$/, '');
    if (!line.startsWith('{')) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const { id, summary, next } = obj as Record<string, unknown>;
    if (typeof id !== 'string' || !refs.has(id) || out.has(id)) continue;
    if (typeof summary !== 'string' || !summary.trim()) continue;
    out.set(id, {
      summary: clip(summary, SUMMARY_MAX_CHARS),
      next:
        typeof next === 'string' && next.trim()
          ? clip(next, NEXT_MAX_CHARS)
          : null,
    });
  }
  return out;
}

/** The items with the model's lines put on their chats. */
export function applySummaries<T extends BriefItem>(
  items: readonly T[],
  chats: readonly ChatForSummary[],
  lines: ReadonlyMap<string, { summary: string; next: string | null }>
): T[] {
  const byId = new Map<string, { summary: string; next: string | null }>();
  for (const c of chats) {
    const l = lines.get(c.ref);
    if (l) byId.set(c.item.id, l);
  }
  return items.map((i) => {
    const l = byId.get(i.id);
    return l ? { ...i, summary: l.summary, next: l.next } : i;
  });
}
