import { knowledgeSourceHash } from './bundle';
import {
  BOT_FIELDS,
  type BotField,
  type BrainAnswer,
  type BrainBundle,
  type BrainPreview,
  type CrmBrainState,
} from './types';

/**
 * What applying `bundle` to a CRM in state `state` would change: the
 * preview an admin approves. Pure; it mirrors `brain_apply_bundle`
 * (migration 384, restated by 396), which imports answers through `kb_import`, so a rule
 * changed there changes here too.
 */

const byKey =
  <T>(get: (x: T) => string) =>
  (a: T, b: T) =>
    get(a) < get(b) ? -1 : get(a) > get(b) ? 1 : 0;

function sameList(a: string[] | null, b: string[]): boolean {
  return a !== null && a.length === b.length && a.every((v, i) => v === b[i]);
}

type StateAnswer = CrmBrainState['answers'][number];

/**
 * kb_import's rule for the status a row ends up with. A row retired in
 * the CRM ('remove') that the brain lists again as a draft comes back
 * for review as 'draft' instead of staying retired.
 */
function effectiveStatus(a: BrainAnswer, cur: StateAnswer): string {
  if (a.status !== 'draft') return a.status;
  if (cur.status === 'remove') return 'draft';
  const textChanged =
    cur.question !== a.question ||
    cur.answer_en !== a.answer_en ||
    cur.answer_ar !== a.answer_ar ||
    cur.audience !== a.audience ||
    cur.handoff_after !== a.handoff_after;
  return cur.status === 'approved' && textChanged ? 'to_confirm' : cur.status;
}

export function diffBundle(
  bundle: BrainBundle,
  state: CrmBrainState
): BrainPreview {
  const blocking: string[] = [];

  const bot: BrainPreview['bot'] = [];
  if (bundle.bot) {
    if (!state.bot) blocking.push('no_ai_config');
    for (const field of BOT_FIELDS) {
      if (!(field in bundle.bot)) continue;
      const to = bundle.bot[field as BotField];
      if (to === undefined) continue;
      const from = state.bot ? state.bot[field] : null;
      const same =
        Array.isArray(to) && Array.isArray(from)
          ? sameList(from, to)
          : state.bot !== null && from === to;
      if (!same) bot.push({ field, from, to });
    }
  }

  const partner_banks: BrainPreview['partner_banks'] =
    bundle.partner_banks === undefined ||
    sameList(state.partner_banks, bundle.partner_banks)
      ? null
      : { from: state.partner_banks, to: bundle.partner_banks };

  let knowledge: BrainPreview['knowledge'] = null;
  if (bundle.knowledge) {
    const managed = new Map(state.managed_docs.map((d) => [d.source_key, d]));
    const inBundle = new Set(bundle.knowledge.map((d) => d.key));
    const added: { key: string; title: string }[] = [];
    const changed: { key: string; title: string }[] = [];
    let unchanged = 0;
    for (const doc of bundle.knowledge) {
      const cur = managed.get(doc.key);
      if (!cur) added.push({ key: doc.key, title: doc.title });
      else if (knowledgeSourceHash(doc) !== cur.source_hash)
        changed.push({ key: doc.key, title: doc.title });
      else unchanged++;
    }
    const removed = state.managed_docs
      .filter((d) => !inBundle.has(d.source_key))
      .map((d) => ({ key: d.source_key, title: d.title }));
    const order = byKey((x: { key: string }) => x.key);
    knowledge = {
      added: added.sort(order),
      changed: changed.sort(order),
      removed: removed.sort(order),
      unchanged,
    };
  }

  let answers: BrainPreview['answers'] = null;
  if (bundle.answers) {
    const current = new Map(state.answers.map((a) => [a.ref, a]));
    const inBundle = new Set(bundle.answers.map((a) => a.ref));
    const added: { ref: string; question: string }[] = [];
    const changed: NonNullable<BrainPreview['answers']>['changed'] = [];
    let unchanged = 0;
    for (const a of bundle.answers) {
      const cur = current.get(a.ref);
      if (!cur) {
        added.push({ ref: a.ref, question: a.question });
        continue;
      }
      const status = effectiveStatus(a, cur);
      // Apply makes every listed ref brain-managed, so a row made in the
      // CRM changes hands even when its text is identical.
      const takesOver = cur.managed_by !== 'brain';
      const differs =
        takesOver ||
        cur.audience !== a.audience ||
        cur.category !== a.category ||
        cur.question !== a.question ||
        cur.answer_en !== a.answer_en ||
        cur.answer_ar !== a.answer_ar ||
        cur.status !== status ||
        cur.handoff_after !== a.handoff_after ||
        cur.source !== a.source ||
        cur.reviewer_notes !== a.notes;
      if (!differs) unchanged++;
      else
        changed.push({
          ref: a.ref,
          question: a.question,
          loses_approval: cur.status === 'approved' && status !== 'approved',
          takes_over: takesOver,
        });
    }
    const removed = state.answers
      .filter(
        (a) =>
          a.managed_by === 'brain' &&
          a.status !== 'remove' &&
          !inBundle.has(a.ref)
      )
      .map((a) => ({ ref: a.ref, question: a.question }));
    const order = byKey((x: { ref: string }) => x.ref);
    answers = {
      added: added.sort(order),
      changed: changed.sort(order),
      removed: removed.sort(order),
      unchanged,
    };
  }

  const tests: BrainPreview['tests'] = bundle.tests
    ? {
        cases: bundle.tests.cases.length,
        hard: bundle.tests.cases.filter((c) => c.severity === 'hard').length,
      }
    : null;

  return { bot, partner_banks, knowledge, answers, tests, blocking };
}

/**
 * Whether a preview of the applied bundle against the CRM shows drift:
 * any bot, partner-bank, knowledge or answer change. `tests` is a count,
 * not a change, so it never counts.
 */
export function previewHasChanges(p: BrainPreview): boolean {
  const lists = (
    s: { added: unknown[]; changed: unknown[]; removed: unknown[] } | null
  ) => s !== null && s.added.length + s.changed.length + s.removed.length > 0;
  return (
    p.bot.length > 0 ||
    p.partner_banks !== null ||
    lists(p.knowledge) ||
    lists(p.answers)
  );
}
