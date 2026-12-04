import { describe, expect, it } from 'vitest';
import { diffBundle } from './diff';
import { knowledgeSourceHash } from './bundle';
import {
  BUNDLE_FORMAT,
  BUNDLE_VERSION,
  type BrainAnswer,
  type BrainBundle,
  type BrainTestCase,
  type CrmBrainState,
} from './types';

const bundleOf = (p: Partial<BrainBundle> = {}): BrainBundle => ({
  format: BUNDLE_FORMAT,
  version: BUNDLE_VERSION,
  ...p,
});

const bot = {
  system_prompt: 'P',
  strict_grounding: true,
  handoff_message: 'H',
  escalation_keywords: ['a', 'b'],
  sensitive_data_reply: 'S',
  escalation_message: 'E',
};

const emptyState = (o: Partial<CrmBrainState> = {}): CrmBrainState => ({
  bot: null,
  partner_banks: null,
  managed_docs: [],
  answers: [],
  applied: null,
  ...o,
});

const ans = (o: Partial<BrainAnswer> = {}): BrainAnswer => ({
  ref: 'KB-001',
  audience: 'prospective_client',
  category: 'fees',
  question: 'Q?',
  answer_en: 'A',
  answer_ar: null,
  handoff_after: false,
  status: 'approved',
  source: null,
  notes: null,
  ...o,
});

const row = (
  a: BrainAnswer,
  o: Partial<CrmBrainState['answers'][number]> = {}
): CrmBrainState['answers'][number] => ({
  ref: a.ref,
  audience: a.audience,
  category: a.category,
  question: a.question,
  answer_en: a.answer_en,
  answer_ar: a.answer_ar,
  handoff_after: a.handoff_after,
  status: a.status,
  source: a.source,
  reviewer_notes: a.notes,
  managed_by: 'brain',
  ...o,
});

const tcase = (id: string, severity: 'hard' | 'quality'): BrainTestCase => ({
  id,
  category: 'c',
  severity,
  language: 'en',
  context: '',
  client_message: 'hi',
  expected: [],
  forbidden: [],
  expected_flag: null,
});

const doc = (key: string, title = 'T', content = 'C') => ({
  key,
  title,
  content,
});
const managed = (d: { key: string; title: string; content: string }) => ({
  id: `id-${d.key}`,
  source_key: d.key,
  title: d.title,
  source_hash: knowledgeSourceHash(d),
});

describe('diffBundle: whole bundle', () => {
  it('empty state + full bundle: everything added, blocked without ai config', () => {
    const p = diffBundle(
      bundleOf({
        bot,
        partner_banks: ['WIO'],
        knowledge: [doc('b'), doc('a')],
        answers: [ans({ ref: 'KB-002' }), ans({ ref: 'KB-001' })],
        tests: { handoff_flags: [], cases: [tcase('T001', 'hard')] },
      }),
      emptyState()
    );
    expect(p.blocking).toEqual(['no_ai_config']);
    expect(p.bot.map((b) => b.field)).toEqual([
      'system_prompt',
      'strict_grounding',
      'handoff_message',
      'escalation_keywords',
      'sensitive_data_reply',
      'escalation_message',
    ]);
    expect(p.bot.every((b) => b.from === null)).toBe(true);
    expect(p.partner_banks).toEqual({ from: null, to: ['WIO'] });
    expect(p.knowledge?.added.map((d) => d.key)).toEqual(['a', 'b']);
    expect(p.answers?.added.map((a) => a.ref)).toEqual(['KB-001', 'KB-002']);
    expect(p.tests).toEqual({ cases: 1, hard: 1 });
  });

  it('identical state: no changes, everything unchanged', () => {
    const d = doc('a');
    const a = ans();
    const p = diffBundle(
      bundleOf({
        bot,
        partner_banks: ['WIO', 'UBL'],
        knowledge: [d],
        answers: [a],
      }),
      emptyState({
        bot,
        partner_banks: ['WIO', 'UBL'],
        managed_docs: [managed(d)],
        answers: [row(a)],
      })
    );
    expect(p).toEqual({
      bot: [],
      partner_banks: null,
      knowledge: { added: [], changed: [], removed: [], unchanged: 1 },
      answers: { added: [], changed: [], removed: [], unchanged: 1 },
      tests: null,
      blocking: [],
    });
  });

  it('absent sections are null', () => {
    const p = diffBundle(bundleOf(), emptyState());
    expect(p).toEqual({
      bot: [],
      partner_banks: null,
      knowledge: null,
      answers: null,
      tests: null,
      blocking: [],
    });
  });
});

describe('diffBundle: bot', () => {
  it('an empty bot section with no ai config still blocks', () => {
    const p = diffBundle(bundleOf({ bot: {} }), emptyState());
    expect(p.blocking).toEqual(['no_ai_config']);
    expect(p.bot).toEqual([]);
  });

  it('absent bot does not block', () => {
    expect(diffBundle(bundleOf(), emptyState()).blocking).toEqual([]);
  });

  it('reports string, boolean and keyword changes in field order', () => {
    const p = diffBundle(
      bundleOf({
        bot: {
          sensitive_data_reply: 'S2',
          escalation_keywords: ['b', 'a'],
          strict_grounding: false,
          system_prompt: 'P2',
          handoff_message: 'H',
        },
      }),
      emptyState({ bot })
    );
    expect(p.bot).toEqual([
      { field: 'system_prompt', from: 'P', to: 'P2' },
      { field: 'strict_grounding', from: true, to: false },
      { field: 'escalation_keywords', from: ['a', 'b'], to: ['b', 'a'] },
      { field: 'sensitive_data_reply', from: 'S', to: 'S2' },
    ]);
    expect(p.blocking).toEqual([]);
  });

  it('only present keys are compared', () => {
    const p = diffBundle(
      bundleOf({ bot: { strict_grounding: true } }),
      emptyState({ bot })
    );
    expect(p.bot).toEqual([]);
  });

  it('equal keyword arrays are not a change; a longer one is', () => {
    expect(
      diffBundle(
        bundleOf({ bot: { escalation_keywords: ['a', 'b'] } }),
        emptyState({ bot })
      ).bot
    ).toEqual([]);
    expect(
      diffBundle(
        bundleOf({ bot: { escalation_keywords: ['a', 'b', 'c'] } }),
        emptyState({ bot })
      ).bot
    ).toHaveLength(1);
  });

  it('null current text differs from a value', () => {
    const p = diffBundle(
      bundleOf({ bot: { handoff_message: 'H' } }),
      emptyState({ bot: { ...bot, handoff_message: null } })
    );
    expect(p.bot).toEqual([{ field: 'handoff_message', from: null, to: 'H' }]);
  });
});

describe('diffBundle: escalation_message (396)', () => {
  it('predicts the write brain_apply_bundle makes, and none when equal', () => {
    const p = diffBundle(
      bundleOf({ bot: { escalation_message: 'Sorry' } }),
      emptyState({ bot })
    );
    expect(p.bot).toEqual([
      { field: 'escalation_message', from: 'E', to: 'Sorry' },
    ]);
    expect(
      diffBundle(
        bundleOf({ bot: { escalation_message: 'Sorry' } }),
        emptyState({ bot: { ...bot, escalation_message: 'Sorry' } })
      ).bot
    ).toEqual([]);
  });
});

describe('diffBundle: partner banks', () => {
  it('built-in list (null) to a list is a change', () => {
    expect(
      diffBundle(bundleOf({ partner_banks: ['WIO'] }), emptyState())
        .partner_banks
    ).toEqual({ from: null, to: ['WIO'] });
  });
  it('the same ordered list is null', () => {
    expect(
      diffBundle(
        bundleOf({ partner_banks: ['WIO', 'UBL'] }),
        emptyState({ partner_banks: ['WIO', 'UBL'] })
      ).partner_banks
    ).toBeNull();
  });
  it('a reordered list is a change', () => {
    expect(
      diffBundle(
        bundleOf({ partner_banks: ['UBL', 'WIO'] }),
        emptyState({ partner_banks: ['WIO', 'UBL'] })
      ).partner_banks
    ).toEqual({ from: ['WIO', 'UBL'], to: ['UBL', 'WIO'] });
  });
  it('an empty list against null is a change', () => {
    expect(
      diffBundle(bundleOf({ partner_banks: [] }), emptyState()).partner_banks
    ).toEqual({ from: null, to: [] });
  });
});

describe('diffBundle: knowledge', () => {
  it('add, change content, change title, remove, unchanged', () => {
    const same = doc('same');
    const content = doc('content', 'T', 'old');
    const title = doc('title', 'old', 'C');
    const gone = doc('gone', 'Gone doc');
    const p = diffBundle(
      bundleOf({
        knowledge: [
          doc('new', 'New doc'),
          same,
          { ...content, content: 'new' },
          { ...title, title: 'renamed' },
        ],
      }),
      emptyState({
        managed_docs: [
          managed(gone),
          managed(title),
          managed(content),
          managed(same),
        ],
      })
    );
    expect(p.knowledge).toEqual({
      added: [{ key: 'new', title: 'New doc' }],
      changed: [
        { key: 'content', title: 'T' },
        { key: 'title', title: 'renamed' },
      ],
      removed: [{ key: 'gone', title: 'Gone doc' }],
      unchanged: 1,
    });
  });
  it('a managed doc with a null hash counts as changed', () => {
    const d = doc('a');
    const p = diffBundle(
      bundleOf({ knowledge: [d] }),
      emptyState({ managed_docs: [{ ...managed(d), source_hash: null }] })
    );
    expect(p.knowledge?.changed).toEqual([{ key: 'a', title: 'T' }]);
  });
  it('an empty knowledge section removes every managed doc', () => {
    const p = diffBundle(
      bundleOf({ knowledge: [] }),
      emptyState({ managed_docs: [managed(doc('z')), managed(doc('y'))] })
    );
    expect(p.knowledge?.removed.map((d) => d.key)).toEqual(['y', 'z']);
  });
});

describe('diffBundle: answers', () => {
  it('approved row + unchanged draft stays unchanged', () => {
    const a = ans({ status: 'approved' });
    const p = diffBundle(
      bundleOf({ answers: [{ ...a, status: 'draft' }] }),
      emptyState({ answers: [row(a)] })
    );
    expect(p.answers).toMatchObject({ changed: [], unchanged: 1 });
  });

  it('approved row + draft with changed text loses approval', () => {
    const a = ans();
    const p = diffBundle(
      bundleOf({ answers: [{ ...a, status: 'draft', answer_en: 'New' }] }),
      emptyState({ answers: [row(a)] })
    );
    expect(p.answers?.changed).toEqual([
      {
        ref: 'KB-001',
        question: 'Q?',
        loses_approval: true,
        takes_over: false,
      },
    ]);
  });

  it.each([
    ['question', { question: 'Q2?' }],
    ['answer_ar', { answer_ar: 'ع' }],
    ['audience', { audience: 'existing_client' as const }],
    ['handoff_after', { handoff_after: true }],
  ])('draft with changed %s demotes an approved row', (_n, patch) => {
    const a = ans();
    const p = diffBundle(
      bundleOf({ answers: [{ ...a, ...patch, status: 'draft' }] }),
      emptyState({ answers: [row(a)] })
    );
    expect(p.answers?.changed[0]?.loses_approval).toBe(true);
  });

  it('draft with a changed category only keeps approval', () => {
    const a = ans();
    const p = diffBundle(
      bundleOf({ answers: [{ ...a, status: 'draft', category: 'other' }] }),
      emptyState({ answers: [row(a)] })
    );
    expect(p.answers?.changed).toEqual([
      {
        ref: 'KB-001',
        question: 'Q?',
        loses_approval: false,
        takes_over: false,
      },
    ]);
  });

  it('approved row + bundle to_confirm loses approval', () => {
    const a = ans();
    const p = diffBundle(
      bundleOf({ answers: [{ ...a, status: 'to_confirm' }] }),
      emptyState({ answers: [row(a)] })
    );
    expect(p.answers?.changed[0]?.loses_approval).toBe(true);
  });

  it('approved row + bundle remove loses approval', () => {
    const a = ans();
    const p = diffBundle(
      bundleOf({ answers: [{ ...a, status: 'remove' }] }),
      emptyState({ answers: [row(a)] })
    );
    expect(p.answers?.changed[0]?.loses_approval).toBe(true);
  });

  it('a non-approved row approved by the bundle is a change without loss', () => {
    const a = ans({ status: 'approved' });
    const p = diffBundle(
      bundleOf({ answers: [a] }),
      emptyState({ answers: [row(a, { status: 'to_confirm' })] })
    );
    expect(p.answers?.changed).toEqual([
      {
        ref: 'KB-001',
        question: 'Q?',
        loses_approval: false,
        takes_over: false,
      },
    ]);
  });

  it('a draft over an unchanged to_confirm row keeps its status', () => {
    const a = ans({ status: 'draft' });
    const p = diffBundle(
      bundleOf({ answers: [a] }),
      emptyState({ answers: [row(a, { status: 'to_confirm' })] })
    );
    expect(p.answers?.unchanged).toBe(1);
  });

  it('notes-only change is changed without loss', () => {
    const a = ans();
    const p = diffBundle(
      bundleOf({ answers: [{ ...a, notes: 'checked' }] }),
      emptyState({ answers: [row(a)] })
    );
    expect(p.answers?.changed).toEqual([
      {
        ref: 'KB-001',
        question: 'Q?',
        loses_approval: false,
        takes_over: false,
      },
    ]);
  });

  it.each([
    ['made in the CRM (null)', null],
    ['another owner', 'learner'],
  ])(
    'a row %s with identical text is changed and taken over',
    (_n, managedBy) => {
      const a = ans();
      const p = diffBundle(
        bundleOf({ answers: [a] }),
        emptyState({ answers: [row(a, { managed_by: managedBy })] })
      );
      expect(p.answers).toMatchObject({
        changed: [
          {
            ref: 'KB-001',
            question: 'Q?',
            loses_approval: false,
            takes_over: true,
          },
        ],
        unchanged: 0,
      });
    }
  );

  it('a CRM row whose text also changes is taken over and can lose approval', () => {
    const a = ans();
    const p = diffBundle(
      bundleOf({ answers: [{ ...a, status: 'to_confirm' }] }),
      emptyState({ answers: [row(a, { managed_by: null })] })
    );
    expect(p.answers?.changed).toEqual([
      { ref: 'KB-001', question: 'Q?', loses_approval: true, takes_over: true },
    ]);
  });

  it('a retired row listed again as a draft comes back for review', () => {
    const a = ans({ status: 'draft' });
    const p = diffBundle(
      bundleOf({ answers: [a] }),
      emptyState({ answers: [row(a, { status: 'remove' })] })
    );
    expect(p.answers).toMatchObject({
      changed: [
        {
          ref: 'KB-001',
          question: 'Q?',
          loses_approval: false,
          takes_over: false,
        },
      ],
      unchanged: 0,
    });
  });

  it('a retired row the bundle still lists as remove stays unchanged', () => {
    const a = ans({ status: 'remove' });
    const p = diffBundle(
      bundleOf({ answers: [a] }),
      emptyState({ answers: [row(a)] })
    );
    expect(p.answers).toMatchObject({ changed: [], unchanged: 1 });
  });

  it('a new draft row is added', () => {
    const p = diffBundle(
      bundleOf({ answers: [ans({ status: 'draft' })] }),
      emptyState()
    );
    expect(p.answers?.added).toEqual([{ ref: 'KB-001', question: 'Q?' }]);
  });

  it('removed lists only brain-managed, not-yet-removed refs, ordered', () => {
    const kept = ans({ ref: 'KB-001' });
    const p = diffBundle(
      bundleOf({ answers: [kept] }),
      emptyState({
        answers: [
          row(kept),
          row(ans({ ref: 'KB-009', question: 'Nine' })),
          row(ans({ ref: 'KB-005', question: 'Five' })),
          row(ans({ ref: 'KB-006' }), { managed_by: null }),
          row(ans({ ref: 'KB-007' }), { status: 'remove' }),
          row(ans({ ref: 'LRN-1' }), { managed_by: 'learner' }),
        ],
      })
    );
    expect(p.answers?.removed).toEqual([
      { ref: 'KB-005', question: 'Five' },
      { ref: 'KB-009', question: 'Nine' },
    ]);
    expect(p.answers?.unchanged).toBe(1);
  });

  it('lists are ordered by ref', () => {
    const a1 = ans({ ref: 'KB-001' });
    const a2 = ans({ ref: 'KB-002' });
    const p = diffBundle(
      bundleOf({
        answers: [
          { ...a2, notes: 'x' },
          { ...a1, notes: 'x' },
        ],
      }),
      emptyState({ answers: [row(a2), row(a1)] })
    );
    expect(p.answers?.changed.map((c) => c.ref)).toEqual(['KB-001', 'KB-002']);
  });
});

describe('diffBundle: tests', () => {
  it('counts cases and hard cases', () => {
    const p = diffBundle(
      bundleOf({
        tests: {
          handoff_flags: [],
          cases: [
            tcase('T001', 'hard'),
            tcase('T002', 'quality'),
            tcase('T003', 'hard'),
          ],
        },
      }),
      emptyState()
    );
    expect(p.tests).toEqual({ cases: 3, hard: 2 });
  });
});
