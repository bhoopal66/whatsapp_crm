/**
 * The trial's analysis prompt: the CRM's own for a call (migration 402,
 * the text masked the same way), so the two can be compared, plus one
 * thing only this transcript has: the speech model marked who speaks.
 * Pure.
 */
import {
  buildCallAnalysisPrompt,
  type BuiltPrompt,
} from '@/lib/call-analysis/prompt';
import { extractJsonObject } from '@/lib/call-analysis/report';
import type { CallFacts } from '@/lib/call-assist/prompt';
import type { Locale } from '@/i18n/locales';

import { linesToText, type TrialLine } from './lines';

const WHO_SPEAKS = [
  'The speech model marked who speaks as "Speaker 1", "Speaker 2". A mark can be wrong, and it does not say which of them is our team member.',
  'Add one more key to the JSON object: "teamSpeaker", the number of the speaker who is our team member, or null when you cannot tell.',
].join('\n');

export function buildTrialPrompt(args: {
  facts: CallFacts;
  lines: readonly TrialLine[];
  locale: Locale;
}): BuiltPrompt {
  const built = buildCallAnalysisPrompt({
    facts: args.facts,
    transcript: linesToText(args.lines),
    locale: args.locale,
  });
  if (!args.lines.some((l) => l.s !== null)) return built;
  return {
    systemPrompt: built.systemPrompt,
    messages: built.messages.map((m, i) =>
      i === built.messages.length - 1
        ? { ...m, content: `${m.content}\n\n${WHO_SPEAKS}` }
        : m
    ),
  };
}

/** The speaker the model took for our team member, if the text has them. */
export function readTeamSpeaker(
  answer: string,
  lines: readonly TrialLine[]
): number | null {
  const o = extractJsonObject(answer);
  const n =
    o && typeof o === 'object'
      ? (o as { teamSpeaker?: unknown }).teamSpeaker
      : null;
  return typeof n === 'number' && lines.some((l) => l.s === n) ? n : null;
}
