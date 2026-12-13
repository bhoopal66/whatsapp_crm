/**
 * The words of a change checker bell (`change_check_failed`, 427). Stored
 * in English on the row, as every system bell's text is
 * (lib/whatsapp/reconnect-reminders.ts). Built only from the finding's
 * evidence, which holds ids, codes, stage names and dates: never customer
 * or document text. The case is named by its reference number, a code
 * the CRM gives it.
 */
import type { ChangeCheckKey } from './keys';

/** Who the bell is for: the person who made the change, or their checker. */
export type BellRecipient = 'maker' | 'checker';

/** Doc keys named in a bell's body at most; the case page lists them all. */
const BODY_KEYS_MAX = 5;

const text = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v : null;

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : 0;

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

function keyList(v: unknown): string {
  const keys = Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string')
    : [];
  if (keys.length === 0) return '';
  const shown = keys.slice(0, BODY_KEYS_MAX).join(', ');
  return keys.length > BODY_KEYS_MAX
    ? `: ${shown} and ${keys.length - BODY_KEYS_MAX} more`
    : `: ${shown}`;
}

/** What went wrong, in a few words, and in a sentence. */
function problem(
  key: ChangeCheckKey,
  ev: Record<string, unknown>,
  caseName: string
): { short: string; sentence: string } {
  // `caseName` reads mid-sentence ("case TC-1", "a case").
  const caseStart = caseName.charAt(0).toUpperCase() + caseName.slice(1);
  const stage = text(ev.to_stage) ?? 'a later stage';
  const docKey = text(ev.doc_key);
  switch (key) {
    case 'case_stage_docs_missing': {
      const n = count(ev.doc_count);
      return {
        short: `documents missing at ${stage}`,
        sentence:
          `${caseStart} was moved to ${stage} while ` +
          `${plural(n, 'document was', 'documents were')} still requested ` +
          `or rejected${keyList(ev.doc_keys)}.`,
      };
    }
    case 'case_final_open_tasks': {
      const n = count(ev.task_count);
      return {
        short: `open tasks at ${stage}`,
        sentence:
          `${caseStart} was moved to ${stage} with ` +
          `${plural(n, 'task', 'tasks')} still open or blocked.`,
      };
    }
    case 'case_file_wrong_contact':
      return {
        short: 'a file of another customer',
        sentence:
          `A file filed to ${caseName}` +
          `${docKey ? ` as ${docKey}` : ''} belongs to a different ` +
          'customer than the case.',
      };
    case 'case_file_expired_passed': {
      const expires = text(ev.expires_on);
      return {
        short: 'an expired document passed',
        sentence:
          `A ${docKey ?? 'document'} file on ${caseName} passed ` +
          `although it expired${expires ? ` on ${expires}` : ''}.`,
      };
    }
    default: {
      const never: never = key;
      throw new Error(`unknown check ${String(never)}`);
    }
  }
}

/**
 * The bell for one recipient. `otherTold`: whether the other side (the
 * checker for the maker, the maker for the checker) gets a bell too, so
 * the text never claims someone was told who was not.
 */
export function changeCheckBell(
  finding: { checkKey: ChangeCheckKey; evidence: Record<string, unknown> },
  recipient: BellRecipient,
  caseRef: string | null,
  otherTold: boolean
): { title: string; body: string } {
  const caseName = caseRef ? `case ${caseRef}` : 'a case';
  const p = problem(finding.checkKey, finding.evidence, caseName);
  if (recipient === 'maker') {
    return {
      title: `Check your change: ${p.short}`,
      body:
        `${p.sentence} Please put it right` +
        (otherTold ? '; the person who checks your work was told too.' : '.'),
    };
  }
  return {
    title: `A change to check: ${p.short}`,
    body:
      `${p.sentence} You check this work` +
      (otherTold ? '; the person who made the change was told too.' : '.'),
  };
}
