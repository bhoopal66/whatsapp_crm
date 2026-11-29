/**
 * Jev judgments for one sorting-queue upload (spec v2 section 7, J1-J10;
 * migration 247). ADVICE ONLY (R1): this module reads the item, asks the
 * port, stores the answers and returns a `DeskSuggestions` payload. It
 * never files, links, rejects, marks a duplicate, changes a stage,
 * drafts or sends a message; a person does, and the suggestion is never
 * pre-selected for them. judge.test.ts reads this file to keep it so.
 *
 * Order:
 *  1. Not configured (no port): `not_configured` (the route answers 501).
 *  2. The workspace switch is off (the default): `off`, nothing asked.
 *  3. The item, as the SQL lets this sorter see it (refusals propagate).
 *  4. Request 1, every independent question at once: J1 kind, J2 bank,
 *     J3 document type, J5 same legal entity, J6 the document asked for,
 *     J7 legible / complete, J10 needs action / urgency. Questions whose
 *     state is missing (no text layer, no note, no tagged slot) are left
 *     out, never guessed.
 *  5. Request 2, only for what request 1 built: J4 the case (candidates
 *     narrowed to J2's bank), J8 the licence number / expiry / legal name
 *     among the spans the CODE found (after J3 says trade licence), J9
 *     re-scan of an earlier version (after J3 names the slot).
 *  6. Every answer is recorded (247's jev_judgments: hashes and keys,
 *     never text). Shadow: stored, nothing shown. Live: banded payload.
 *
 * Masking (mask.ts) runs on every text before it is put in a state;
 * the port adds the transfer register and timeouts (2 s, one retry).
 * A failed request records its questions with the error code and gives
 * no suggestions; intake never waits on any of this.
 */
import { createHash } from 'node:crypto';

import {
  readChoice,
  readNoul,
  readScore,
  shownBand,
  thresholdsFor,
  type Band,
  type JudgeSettings,
} from './bands';
import { maskClip } from './mask';
import type {
  JudgeAnswer,
  JudgeErrorCode,
  JudgePort,
  JudgeQuestions,
} from './port';
import {
  DOC_OTHER,
  DOC_UNREADABLE,
  JUDGE_QS_VERSION,
  KIND_OPTIONS,
  MAX_CASES,
  MAX_VERSIONS,
  NO_BANK,
  NONE,
  URGENCY_LEVELS,
  actionQuestion,
  askedForQuestion,
  bankQuestion,
  caseQuestion,
  completeQuestion,
  docTypeQuestion,
  kindQuestion,
  legibleQuestion,
  rescanQuestion,
  sameEntityQuestion,
  spanQuestion,
  urgencyQuestion,
  type KindOption,
  type SpanField,
} from './questions';
import { markSpans, spansFor, type Span } from './spans';
import type {
  ItemCandidate,
  ItemInput,
  JudgeStore,
  JudgmentRow,
  VersionFile,
} from './store';
import type { DocText } from './text';

export type ShownBand = 'strong' | 'possible';

export type FlagCode =
  | 'company_differs'
  | 'not_requested_doc'
  | 'illegible'
  | 'incomplete'
  | 'possible_rescan'
  | 'info_needs_action';

export interface Banded<T> {
  value: T;
  band: ShownBand;
}

export interface CaseCandidateSuggestion {
  caseId: string;
  caseNumber: string | null;
  bankCode: string;
  /** null: Jev gave this case less than the Possible threshold. */
  band: ShownBand | null;
  /** Plain words, built by the code from the item's own facts. */
  reason: string;
}

/** What the screens render for one upload (live mode only). */
export interface DeskSuggestions {
  itemId: string;
  questionVersion: string;
  /** "Trade licence - STRONG": the document type, as one line. */
  readsAs: { line: string; text: string; band: ShownBand } | null;
  kind: Banded<KindOption> | null;
  bank: { code: string; name: string; band: ShownBand } | null;
  docType: { docKey: string; label: string; band: ShownBand } | null;
  /** The legal name the code found in the file, picked by J8. */
  companyInFile: Banded<string> | null;
  fields: {
    licenceNo: Banded<string> | null;
    expiry: Banded<string> | null;
    legalName: Banded<string> | null;
  };
  cases: {
    /** Never pre-selected by the screens; null when unsure or close. */
    suggestedCaseId: string | null;
    /** The top two were within the margin: both listed, none suggested. */
    close: boolean;
    candidates: CaseCandidateSuggestion[];
  };
  flags: { code: FlagCode; band: ShownBand; level?: number }[];
}

export type JudgeOutcome =
  | { status: 'not_configured' }
  | { status: 'off' }
  | { status: 'shadow'; recorded: number }
  | { status: 'unavailable'; reason: JudgeErrorCode }
  | { status: 'live'; suggestions: DeskSuggestions };

export interface RunDeps {
  store: Pick<JudgeStore, 'settings' | 'itemInput' | 'versions' | 'record'>;
  port: JudgePort | null;
  /** The upload's own text (text.ts). */
  itemText: (input: ItemInput) => Promise<DocText>;
  /** An earlier version's text (text.ts). */
  versionText: (v: VersionFile) => Promise<DocText>;
}

const sha256 = (v: unknown) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');

const humanise = (k: string) =>
  k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

const SPAN_QUESTION: Record<SpanField, string> = {
  licence_no: 'j8_licence_no',
  expiry: 'j8_expiry',
  legal_name: 'j8_legal_name',
};

interface Asked {
  questionId: string;
  subKey?: string;
  /** maps a raw choice key to the stored answer (J4: case id) */
  mapAnswer?: (key: string) => string;
}

interface Reading {
  questionId: string;
  subKey?: string;
  answer: string;
  p: number;
  band: Band;
  shown: Band;
  probabilities?: Record<string, number>;
  runnerUp?: number;
  level?: number;
}

const NO_MATCH = [NO_BANK, DOC_OTHER, DOC_UNREADABLE, NONE, 'not_case_related'];

export async function judgeItem(
  deps: RunDeps,
  actor: string,
  account: string,
  itemId: string
): Promise<JudgeOutcome> {
  if (!deps.port) return { status: 'not_configured' };
  const settings = await deps.store.settings(actor, account);
  if (!settings.enabled) return { status: 'off' };
  const input = await deps.store.itemInput(actor, account, itemId);
  const port = deps.port;
  const mode = settings.mode;
  const live = mode === 'live';
  const it = input.item;
  const contextBank = it.bankCode ?? it.queueBankCode ?? null;
  const text = await deps.itemText(input).catch(() => null);
  const readable = !!text?.readable;

  const checklistFor = (bank: string | null) => {
    if (bank && input.checklists[bank]?.length) return input.checklists[bank]!;
    const seen = new Map<string, string>();
    for (const docs of Object.values(input.checklists))
      for (const d of docs)
        if (!seen.has(d.docKey)) seen.set(d.docKey, d.label);
    return [...seen].map(([docKey, label]) => ({ docKey, label }));
  };
  const labelOf = (docKey: string, bank: string | null) =>
    checklistFor(bank).find((d) => d.docKey === docKey)?.label ??
    humanise(docKey);

  const upload = {
    file_name: maskClip(it.originalName, 120),
    type: maskClip(it.mime, 40),
    note: maskClip(it.note, 600),
    text: readable ? maskClip(text!.firstPage, 1500) : '',
  };

  const rows: JudgmentRow[] = [];
  const readings = new Map<string, Reading>();
  const key = (q: string, sub?: string) => (sub ? `${q}:${sub}` : q);

  /** Asks one request, reads every answer into `readings`, records rows. */
  const ask = async (
    state: Record<string, unknown>,
    questions: JudgeQuestions,
    asked: Record<string, Asked>
  ): Promise<JudgeErrorCode | null> => {
    const hash = sha256({ state, questions });
    const res = await port.ask(state, questions, { accountId: account });
    for (const [rid, q] of Object.entries(questions)) {
      const a = asked[rid]!;
      const base = {
        question_id: a.questionId,
        question_version: JUDGE_QS_VERSION,
        sub_key: a.subKey ?? null,
        bank_code: contextBank,
        state_sha256: hash,
        mode,
        latency_ms: Math.round(res.latencyMs),
      } as const;
      if (!res.ok) {
        rows.push({ ...base, band: 'none', error_code: res.errorCode });
        continue;
      }
      const ans = res.answers[rid] as JudgeAnswer;
      const t = thresholdsFor(settings, a.questionId);
      let r: Reading;
      if (ans.type === 'choice' && q.type === 'choice') {
        const c = readChoice(ans.choice, ans.probabilities, NO_MATCH, t);
        r = {
          questionId: a.questionId,
          subKey: a.subKey,
          answer: a.mapAnswer ? a.mapAnswer(c.choice) : c.choice,
          p: c.p,
          band: c.band,
          shown: 'none',
          probabilities: ans.probabilities,
          runnerUp: c.runnerUp,
        };
      } else if (ans.type === 'noul') {
        const nr = readNoul(ans.p, t);
        r = {
          questionId: a.questionId,
          subKey: a.subKey,
          answer: nr.answer,
          p: nr.p,
          band: nr.band,
          shown: 'none',
        };
      } else if (ans.type === 'score' && q.type === 'score') {
        const sr = readScore(ans.score, ans.confidence, q.levels.length, t);
        r = {
          questionId: a.questionId,
          subKey: a.subKey,
          answer: String(sr.level),
          p: Math.max(0, Math.min(1, ans.confidence || 0)),
          band: sr.band,
          shown: 'none',
          level: sr.level,
        };
      } else {
        rows.push({ ...base, band: 'none', error_code: 'BAD_RESPONSE' });
        continue;
      }
      r.shown = shownBand(
        r.band,
        settings,
        a.questionId,
        JUDGE_QS_VERSION,
        contextBank
      );
      readings.set(key(a.questionId, a.subKey), r);
      rows.push({
        ...base,
        answer: r.answer,
        p: Number(r.p.toFixed(4)),
        probabilities: r.probabilities
          ? Object.fromEntries(
              Object.entries(r.probabilities).map(([k, v]) => [
                k,
                Number(Math.max(0, Math.min(1, Number(v) || 0)).toFixed(4)),
              ])
            )
          : null,
        band: r.band,
        band_shown: live ? r.shown : null,
      });
    }
    return res.ok ? null : res.errorCode;
  };

  // ---------- request 1: independent questions ----------
  const q1: JudgeQuestions = {};
  const a1: Record<string, Asked> = {};
  const s1: Record<string, unknown> = { upload };
  const put = (rid: string, q: JudgeQuestions[string], a: Asked) => {
    q1[rid] = q;
    a1[rid] = a;
  };
  put('j1_kind', kindQuestion(), { questionId: 'j1_kind' });
  if (input.banks.length > 0)
    put('j2_bank', bankQuestion(input.banks), { questionId: 'j2_bank' });
  const docs3 = checklistFor(it.bankCode);
  if (docs3.length > 0)
    put('j3_doc_type', docTypeQuestion(docs3), { questionId: 'j3_doc_type' });
  if (readable) {
    const names = [
      ...new Set(
        input.candidates
          .filter((c) => c.byRef || !input.candidates.some((x) => x.byRef))
          .map((c) => c.legalName)
          .filter((x): x is string => !!x)
      ),
    ];
    if (names.length === 1) {
      s1.customer = maskClip(names[0], 200);
      put('j5_same_entity', sameEntityQuestion(), {
        questionId: 'j5_same_entity',
      });
    }
    if (it.docKey) {
      s1.requested = maskClip(labelOf(it.docKey, it.bankCode), 200);
      put('j6_asked_for', askedForQuestion(), { questionId: 'j6_asked_for' });
    }
    put('j7_legible', legibleQuestion(), { questionId: 'j7_legible' });
    put('j7_complete', completeQuestion(), { questionId: 'j7_complete' });
  }
  if (upload.note.trim()) {
    put('j10_action', actionQuestion(), { questionId: 'j10_action' });
    put('j10_urgency', urgencyQuestion(), { questionId: 'j10_urgency' });
  }
  const err1 = await ask(s1, q1, a1);

  // ---------- request 2: what request 1 built ----------
  let candidates: ItemCandidate[] = [];
  let spans: Span[] = [];
  let err2: JudgeErrorCode | null = null;
  if (!err1) {
    const j2 = readings.get('j2_bank');
    const bankPick =
      j2 && j2.band !== 'none' && j2.answer !== NO_BANK
        ? j2.answer
        : it.bankCode;
    const inBank = input.candidates.filter((c) => c.bankCode === bankPick);
    candidates = (inBank.length > 0 ? inBank : input.candidates).slice(
      0,
      MAX_CASES
    );
    const j3 = readings.get('j3_doc_type');
    const docKey =
      j3 && j3.band !== 'none' && !NO_MATCH.includes(j3.answer)
        ? j3.answer
        : it.docKey;

    const q2: JudgeQuestions = {};
    const a2: Record<string, Asked> = {};
    const s2: Record<string, unknown> = { upload };
    if (candidates.length > 0) {
      const cases: Record<string, unknown> = {};
      candidates.forEach((c, k) => {
        cases[`c${k + 1}`] = {
          bank: maskClip(c.bankCode, 40),
          product: maskClip(c.product, 80),
          still_needs: c.missing
            .slice(0, 12)
            .map((d) => maskClip(labelOf(d, c.bankCode), 60)),
        };
      });
      s2.cases = cases;
      q2.j4_case = caseQuestion(candidates.length);
      a2.j4_case = {
        questionId: 'j4_case',
        mapAnswer: (k) => {
          const m = /^c(\d+)$/.exec(k);
          const c = m ? candidates[Number(m[1]) - 1] : undefined;
          return c ? c.caseId : NONE;
        },
      };
    }
    if (readable && docKey && /licen[cs]e/.test(docKey)) {
      const marked = markSpans(text!.firstPages);
      spans = marked.spans;
      if (spans.length > 0) {
        // The marked text replaces `upload.text` for this request only.
        s2.upload = { ...upload, text: maskClip(marked.text, 3000) };
        for (const field of ['licence_no', 'expiry', 'legal_name'] as const) {
          const keys = spansFor(spans, field).map((s) => s.key);
          if (keys.length === 0) continue;
          const rid = SPAN_QUESTION[field];
          q2[rid] = spanQuestion(field, keys);
          a2[rid] = { questionId: rid };
        }
      }
    }
    const target =
      candidates.find((c) => c.byRef) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    if (readable && docKey && target) {
      const versions = await deps.store
        .versions(actor, account, itemId, target.caseId, docKey)
        .catch(() => [] as VersionFile[]);
      for (const v of versions.slice(0, MAX_VERSIONS)) {
        const vt = await deps.versionText(v).catch(() => null);
        if (!vt?.readable) continue;
        const name = `earlier_${v.versionKey}`;
        s2[name] = maskClip(vt.firstPage, 1500);
        const rid = `j9_rescan_${v.versionKey}`;
        q2[rid] = rescanQuestion(name);
        a2[rid] = { questionId: 'j9_rescan', subKey: v.versionKey };
      }
    }
    if (Object.keys(q2).length > 0) err2 = await ask(s2, q2, a2);
  }

  const recorded = await deps.store.record(account, itemId, rows);
  if (!live) return { status: 'shadow', recorded };
  if (err1) return { status: 'unavailable', reason: err1 };
  void err2; // request 2 failing leaves request 1's suggestions standing

  return {
    status: 'live',
    suggestions: buildSuggestions(
      input,
      settings,
      readings,
      candidates,
      spans,
      {
        labelOf,
        bankPickTag: it.bankCode,
        docKeyTag: it.docKey,
      }
    ),
  };
}

function buildSuggestions(
  input: ItemInput,
  settings: JudgeSettings,
  readings: Map<string, Reading>,
  candidates: ItemCandidate[],
  spans: Span[],
  ctx: {
    labelOf: (docKey: string, bank: string | null) => string;
    bankPickTag: string | null;
    docKeyTag: string | null;
  }
): DeskSuggestions {
  const get = (q: string) => readings.get(q);
  const visible = (r: Reading | undefined) =>
    r && r.shown !== 'none' && !NO_MATCH.includes(r.answer) ? r : undefined;

  const j1 = visible(get('j1_kind'));
  const j2 = visible(get('j2_bank'));
  const j3 = visible(get('j3_doc_type'));
  const bank = j2 ? input.banks.find((b) => b.code === j2.answer) : undefined;
  const bankCode = bank?.code ?? ctx.bankPickTag;
  const docType = j3
    ? {
        docKey: j3.answer,
        label: ctx.labelOf(j3.answer, bankCode),
        band: j3.shown as ShownBand,
      }
    : null;

  const span = (field: SpanField): Banded<string> | null => {
    const r = visible(get(SPAN_QUESTION[field]));
    const s = r && spans.find((x) => x.key === r.answer);
    return r && s ? { value: s.value, band: r.shown as ShownBand } : null;
  };

  // J4: a suggestion only when the top case leads by the margin.
  const j4 = get('j4_case');
  const t4 = thresholdsFor(settings, 'j4_case');
  const probs = j4?.probabilities ?? {};
  // "Close" compares the top two CASES (the no-match option is not one).
  const pickedKey = `c${candidates.findIndex((c) => c.caseId === j4?.answer) + 1}`;
  const caseRunnerUp = Math.max(
    0,
    ...Object.entries(probs)
      .filter(([k]) => /^c\d+$/.test(k) && k !== pickedKey)
      .map(([, v]) => Number(v) || 0)
  );
  const close = !!j4 && j4.answer !== NONE && j4.p - caseRunnerUp < t4.margin;
  const suggestedCaseId =
    j4 && !close && j4.shown !== 'none' && j4.answer !== NONE
      ? j4.answer
      : null;
  const docKey = docType?.docKey ?? ctx.docKeyTag;
  const caseList: CaseCandidateSuggestion[] = candidates.map((c, k) => {
    const p = Number(probs[`c${k + 1}`] ?? 0);
    let band: ShownBand | null =
      p >= t4.strong ? 'strong' : p >= t4.possible ? 'possible' : null;
    // No STRONG without a lead, and none while demoted.
    if (band === 'strong' && (close || c.caseId !== suggestedCaseId))
      band = 'possible';
    if (band === 'strong' && j4?.shown !== 'strong') band = 'possible';
    const reason = c.byRef
      ? "The upload's reference names this case"
      : docKey && c.missing.includes(docKey)
        ? 'This case still needs this document'
        : bankCode && c.bankCode === bankCode
          ? 'Open case at the same bank'
          : 'Open case of the same company';
    return {
      caseId: c.caseId,
      caseNumber: c.caseNumber,
      bankCode: c.bankCode,
      band,
      reason,
    };
  });

  const flags: DeskSuggestions['flags'] = [];
  const flagIf = (q: string, answer: 'yes' | 'no', code: FlagCode) => {
    const r = get(q);
    if (r && r.answer === answer && r.shown !== 'none')
      flags.push({ code, band: r.shown as ShownBand });
  };
  flagIf('j5_same_entity', 'no', 'company_differs');
  flagIf('j6_asked_for', 'no', 'not_requested_doc');
  flagIf('j7_legible', 'no', 'illegible');
  flagIf('j7_complete', 'no', 'incomplete');
  const rescans = [...readings.values()].filter(
    (r) =>
      r.questionId === 'j9_rescan' && r.answer === 'yes' && r.shown !== 'none'
  );
  if (rescans.length > 0)
    flags.push({
      code: 'possible_rescan',
      band: rescans.some((r) => r.shown === 'strong') ? 'strong' : 'possible',
    });
  const action = get('j10_action');
  if (action && action.answer === 'yes' && action.shown !== 'none') {
    const urgency = get('j10_urgency');
    flags.push({
      code: 'info_needs_action',
      band: action.shown as ShownBand,
      ...(urgency && urgency.shown !== 'none'
        ? { level: Math.min(urgency.level ?? 0, URGENCY_LEVELS.length - 1) }
        : {}),
    });
  }

  return {
    itemId: input.item.id,
    questionVersion: JUDGE_QS_VERSION,
    readsAs: docType
      ? {
          line: `${docType.label} - ${docType.band.toUpperCase()}`,
          text: docType.label,
          band: docType.band,
        }
      : null,
    kind:
      j1 && (KIND_OPTIONS as readonly string[]).includes(j1.answer)
        ? { value: j1.answer as KindOption, band: j1.shown as ShownBand }
        : null,
    bank:
      bank && j2
        ? { code: bank.code, name: bank.name, band: j2.shown as ShownBand }
        : null,
    docType,
    companyInFile: span('legal_name'),
    fields: {
      licenceNo: span('licence_no'),
      expiry: span('expiry'),
      legalName: span('legal_name'),
    },
    cases: { suggestedCaseId, close, candidates: caseList },
    flags,
  };
}
