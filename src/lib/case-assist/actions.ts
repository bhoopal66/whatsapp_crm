/**
 * From the model's suggested case actions to the cards a person
 * confirms. The model names a stage by ordinal only (`prompt.ts`); here
 * each suggestion is checked against the stages the server listed and
 * turned into one WRITE tool call, or dropped: an unknown ordinal, a
 * final stage, a blank or over-long note, a second suggestion of the
 * same kind. Nothing here runs anything.
 *
 * Pure, so every rule is tested.
 */
import { cleanText } from '@/lib/assist/confirm';
import { extractJson } from '@/lib/chat-assist/actions';

import { CASE_ASSIST_MAX_SUGGESTIONS, stageOrdinals } from './prompt';
import {
  CASE_ASSIST_NOTE_MAX,
  parseCaseToolArgs,
  type CaseAssistWriteTool,
  type CaseToolArgs,
} from './tools';

export interface CaseSuggestionRefs {
  caseId: string;
  currentStage: string;
  /** `CaseFacts.nextStages`: allowed next, never final. */
  nextStages: readonly string[];
}

/** What the person sees on a card. */
export type CaseCardView =
  { kind: 'stage'; from: string; to: string } | { kind: 'note'; body: string };

export interface PlannedCaseAction<
  T extends CaseAssistWriteTool = CaseAssistWriteTool,
> {
  tool: T;
  args: CaseToolArgs[T];
  view: CaseCardView;
  why: string;
}

const WHY_MAX = 200;

const str = (v: unknown): string => (typeof v === 'string' ? cleanText(v) : '');
const clip = (s: string, n: number): string =>
  s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`;

export function planCaseActions(
  modelText: string,
  refs: CaseSuggestionRefs
): PlannedCaseAction[] {
  const parsed = extractJson(modelText);
  const list =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { actions?: unknown }).actions
      : null;
  if (!Array.isArray(list)) return [];
  const stages = stageOrdinals(refs.nextStages);
  const out: PlannedCaseAction[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (out.length >= CASE_ASSIST_MAX_SUGGESTIONS) break;
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    const type = typeof s.type === 'string' ? s.type : '';
    if (seen.has(type)) continue;
    const why = clip(str(s.why), WHY_MAX);
    let planned: PlannedCaseAction | null = null;
    if (type === 'stage') {
      const hit = stages.find((x) => x.ordinal === str(s.to));
      const args = hit
        ? parseCaseToolArgs('case_move_stage', {
            caseId: refs.caseId,
            from: refs.currentStage,
            to: hit.stage,
          })
        : null;
      if (args)
        planned = {
          tool: 'case_move_stage',
          args,
          view: { kind: 'stage', from: args.from, to: args.to },
          why,
        };
    } else if (type === 'note') {
      const body = clip(
        typeof s.text === 'string'
          ? s.text
              .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\n' ? '\n' : ' '))
              .trim()
          : '',
        CASE_ASSIST_NOTE_MAX
      ).trim();
      const args = body
        ? parseCaseToolArgs('case_add_note', { caseId: refs.caseId, body })
        : null;
      if (args)
        planned = {
          tool: 'case_add_note',
          args,
          view: { kind: 'note', body },
          why,
        };
    }
    if (!planned) continue;
    seen.add(type);
    out.push(planned);
  }
  return out;
}
