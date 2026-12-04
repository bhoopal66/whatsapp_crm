/**
 * Brain sync: checksum and strict validation of a published bundle.
 *
 * `validateBundle` is the only door a bundle passes through: it refuses
 * unknown keys anywhere, trims every string, counts limits in Unicode
 * code points (the same unit as Postgres `char_length`), and returns a
 * NEW normalized object, so nothing downstream ever holds the parsed
 * input. Issue messages never echo free text from the bundle (only
 * short, pattern-shaped identifiers such as a ref or a bank code).
 */
import { createHash } from 'node:crypto';

import { BANKS } from '@/lib/typesafe/banks';

import {
  ANSWER_AUDIENCES,
  ANSWER_REF_RE,
  BOT_FIELDS,
  BRAIN_ANSWER_STATUSES,
  BUNDLE_FORMAT,
  BUNDLE_LIMITS,
  BUNDLE_VERSION,
  KNOWLEDGE_KEY_RE,
  RESERVED_ANSWER_REF_PREFIX,
  TEST_FLAG_RE,
  TEST_ID_RE,
  TO_CONFIRM_RE,
  type AnswerAudience,
  type BrainAnswer,
  type BrainAnswerStatus,
  type BrainBotSettings,
  type BrainBundle,
  type BrainKnowledgeDoc,
  type BrainTestCase,
  type BrainTests,
  type BundleIssue,
  type ManagedSection,
} from './types';

/** Issues kept before the rest are folded into one "and N more". */
export const MAX_BUNDLE_ISSUES = 50;

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * `sha256sum` output: `<hex>  crm-bundle.json`. Only the first token
 * matters; it must be 64 hex characters. Returned lowercased.
 */
export function parseSidecar(text: string): string | null {
  const first = text.trim().split(/\s+/, 1)[0] ?? '';
  return /^[0-9a-fA-F]{64}$/.test(first) ? first.toLowerCase() : null;
}

/**
 * md5 of `title + "\n" + content` as UTF-8: the same value as
 * Postgres `md5(title || E'\n' || content)`, which the apply SQL stores.
 */
export function knowledgeSourceHash(doc: {
  title: string;
  content: string;
}): string {
  return createHash('md5')
    .update(`${doc.title}\n${doc.content}`, 'utf8')
    .digest('hex');
}

export function catalogueBankCodes(): ReadonlySet<string> {
  return new Set(BANKS.map((b) => b.code));
}

export function bundleSections(b: BrainBundle): ManagedSection[] {
  const out: ManagedSection[] = [];
  if (b.bot) {
    for (const f of BOT_FIELDS) if (b.bot[f] !== undefined) out.push(f);
  }
  if (b.partner_banks !== undefined) out.push('partner_banks');
  if (b.knowledge !== undefined) out.push('knowledge');
  if (b.answers !== undefined) out.push('answers');
  if (b.tests !== undefined) out.push('tests');
  return out;
}

// ---------------------------------------------------------------------------
// Validation

export type ValidateBundleResult =
  { ok: true; bundle: BrainBundle } | { ok: false; issues: BundleIssue[] };

type Obj = Record<string, unknown>;

const TOP_KEYS = [
  'format',
  'version',
  'bot',
  'partner_banks',
  'knowledge',
  'answers',
  'tests',
] as const;
const KNOWLEDGE_KEYS = ['key', 'title', 'content'] as const;
const ANSWER_KEYS = [
  'ref',
  'audience',
  'category',
  'question',
  'answer_en',
  'answer_ar',
  'handoff_after',
  'status',
  'source',
  'notes',
] as const;
const TESTS_KEYS = ['handoff_flags', 'cases'] as const;
const TEST_CASE_KEYS = [
  'id',
  'category',
  'severity',
  'language',
  'context',
  'client_message',
  'expected',
  'forbidden',
  'expected_flag',
] as const;
const SEVERITIES = ['hard', 'quality'] as const;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function codePoints(s: string): number {
  return [...s].length;
}

/** A bundle-supplied identifier, shortened so a message stays readable. */
function quote(s: string): string {
  const cps = [...s];
  return JSON.stringify(cps.length > 40 ? `${cps.slice(0, 40).join('')}…` : s);
}

function at(base: string, key: string): string {
  const cps = [...key];
  const shown = cps.length > 60 ? `${cps.slice(0, 60).join('')}…` : key;
  return base ? `${base}.${shown}` : shown;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

class Issues {
  readonly kept: BundleIssue[] = [];
  total = 0;

  add(path: string, message: string): void {
    this.total += 1;
    if (this.kept.length < MAX_BUNDLE_ISSUES) this.kept.push({ path, message });
  }

  list(): BundleIssue[] {
    const more = this.total - this.kept.length;
    if (more <= 0) return [...this.kept];
    return [
      ...this.kept,
      { path: '', message: `and ${plural(more, 'more issue')}` },
    ];
  }
}

interface StrRule {
  min: number;
  max: number;
}

class Validator {
  readonly issues = new Issues();

  constructor(private readonly bankCodes: ReadonlySet<string>) {}

  onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
    for (const k of Object.keys(o)) {
      if (!allowed.includes(k)) {
        this.issues.add(at(path, k), 'Unknown field; remove it');
      }
    }
  }

  /** A trimmed string within [min, max] code points, or undefined. */
  str(v: unknown, path: string, rule: StrRule): string | undefined {
    if (typeof v !== 'string') {
      this.issues.add(path, 'Must be text');
      return undefined;
    }
    const s = v.trim();
    const n = codePoints(s);
    if (n < rule.min) {
      this.issues.add(
        path,
        rule.min === 1
          ? 'Must not be empty'
          : `Must be at least ${plural(rule.min, 'character')}`
      );
      return undefined;
    }
    if (n > rule.max) {
      this.issues.add(
        path,
        `Too long: ${plural(n, 'character')}, the limit is ${rule.max.toLocaleString('en-US')}`
      );
      return undefined;
    }
    return s;
  }

  /** null, or a string that becomes null when empty after trimming. */
  nullableStr(
    v: unknown,
    path: string,
    max: number
  ): string | null | undefined {
    if (v === null) return null;
    if (typeof v === 'string' && v.trim() === '') return null;
    return this.str(v, path, { min: 1, max });
  }

  bool(v: unknown, path: string): boolean | undefined {
    if (typeof v !== 'boolean') {
      this.issues.add(path, 'Must be true or false');
      return undefined;
    }
    return v;
  }

  oneOf<T extends string>(
    v: unknown,
    path: string,
    allowed: readonly T[]
  ): T | undefined {
    if (
      typeof v === 'string' &&
      (allowed as readonly string[]).includes(v.trim())
    ) {
      return v.trim() as T;
    }
    this.issues.add(path, `Must be one of: ${allowed.join(', ')}`);
    return undefined;
  }

  pattern(
    v: unknown,
    path: string,
    re: RegExp,
    what: string
  ): string | undefined {
    if (typeof v !== 'string') {
      this.issues.add(path, 'Must be text');
      return undefined;
    }
    const s = v.trim();
    if (!re.test(s)) {
      this.issues.add(path, `Not a valid ${what}`);
      return undefined;
    }
    return s;
  }

  /** An array within [min, max] items, or undefined (items not checked). */
  list(
    v: unknown,
    path: string,
    min: number,
    max: number
  ): unknown[] | undefined {
    if (!Array.isArray(v)) {
      this.issues.add(path, 'Must be a list');
      return undefined;
    }
    if (v.length < min) {
      this.issues.add(
        path,
        `Must hold at least ${plural(min, 'item')}; leave the field out instead of sending it empty`
      );
      return undefined;
    }
    if (v.length > max) {
      this.issues.add(
        path,
        `Too many items: ${v.length.toLocaleString('en-US')}, the limit is ${max.toLocaleString('en-US')}`
      );
      return undefined;
    }
    return v;
  }

  /** Items must be keyed objects with exactly `keys`; all are required. */
  item(v: unknown, path: string, keys: readonly string[]): Obj | undefined {
    if (!isObj(v)) {
      this.issues.add(path, 'Must be an object');
      return undefined;
    }
    this.onlyKeys(v, keys, path);
    let complete = true;
    for (const k of keys) {
      if (!Object.hasOwn(v, k)) {
        this.issues.add(at(path, k), 'Missing field');
        complete = false;
      }
    }
    return complete ? v : undefined;
  }

  bot(v: unknown): BrainBotSettings | undefined {
    if (!isObj(v)) {
      this.issues.add('bot', 'Must be an object');
      return undefined;
    }
    this.onlyKeys(v, BOT_FIELDS, 'bot');
    const L = BUNDLE_LIMITS;
    const out: BrainBotSettings = {};
    if (v.system_prompt !== undefined) {
      out.system_prompt = this.str(v.system_prompt, 'bot.system_prompt', {
        min: 1,
        max: L.systemPromptChars,
      });
    }
    if (v.strict_grounding !== undefined) {
      out.strict_grounding = this.bool(
        v.strict_grounding,
        'bot.strict_grounding'
      );
    }
    if (v.handoff_message !== undefined) {
      out.handoff_message = this.str(v.handoff_message, 'bot.handoff_message', {
        min: 1,
        max: L.handoffMessageChars,
      });
    }
    if (v.escalation_keywords !== undefined) {
      out.escalation_keywords = this.keywords(v.escalation_keywords);
    }
    if (v.sensitive_data_reply !== undefined) {
      out.sensitive_data_reply = this.str(
        v.sensitive_data_reply,
        'bot.sensitive_data_reply',
        { min: 1, max: L.sensitiveReplyChars }
      );
    }
    if (v.escalation_message !== undefined) {
      out.escalation_message = this.str(
        v.escalation_message,
        'bot.escalation_message',
        { min: 1, max: L.escalationMessageChars }
      );
    }
    return out;
  }

  keywords(v: unknown): string[] | undefined {
    const path = 'bot.escalation_keywords';
    const arr = this.list(v, path, 0, BUNDLE_LIMITS.escalationKeywords);
    if (!arr) return undefined;
    const out: string[] = [];
    const seen = new Map<string, number>();
    arr.forEach((item, i) => {
      const p = `${path}[${i}]`;
      const s = this.str(item, p, {
        min: 1,
        max: BUNDLE_LIMITS.escalationKeywordChars,
      });
      if (s === undefined) return;
      const folded = s.toLowerCase();
      const first = seen.get(folded);
      if (first !== undefined) {
        this.issues.add(
          p,
          `Repeats ${path}[${first}] (keywords are compared ignoring case)`
        );
        return;
      }
      seen.set(folded, i);
      out.push(s);
    });
    return out;
  }

  partnerBanks(v: unknown): string[] | undefined {
    const arr = this.list(v, 'partner_banks', 1, BUNDLE_LIMITS.partnerBanks);
    if (!arr) return undefined;
    const out: string[] = [];
    const seen = new Map<string, number>();
    arr.forEach((item, i) => {
      const p = `partner_banks[${i}]`;
      if (typeof item !== 'string') {
        this.issues.add(p, 'Must be a bank code');
        return;
      }
      const code = item.trim();
      if (!this.bankCodes.has(code)) {
        this.issues.add(
          p,
          `${quote(code)} is not a bank code in the catalogue`
        );
        return;
      }
      const first = seen.get(code);
      if (first !== undefined) {
        this.issues.add(
          p,
          `${code} is listed twice (also partner_banks[${first}])`
        );
        return;
      }
      seen.set(code, i);
      out.push(code);
    });
    return out;
  }

  knowledge(v: unknown): BrainKnowledgeDoc[] | undefined {
    const L = BUNDLE_LIMITS;
    const arr = this.list(v, 'knowledge', 1, L.knowledgeDocs);
    if (!arr) return undefined;
    const out: BrainKnowledgeDoc[] = [];
    const seen = new Map<string, number>();
    arr.forEach((raw, i) => {
      const p = `knowledge[${i}]`;
      const o = this.item(raw, p, KNOWLEDGE_KEYS);
      if (!o) return;
      const key = this.pattern(
        o.key,
        `${p}.key`,
        KNOWLEDGE_KEY_RE,
        'key (lowercase letters, digits and dashes, up to 80, starting with a letter or digit)'
      );
      const title = this.str(o.title, `${p}.title`, {
        min: 1,
        max: L.knowledgeTitleChars,
      });
      const content = this.str(o.content, `${p}.content`, {
        min: 1,
        max: L.knowledgeContentChars,
      });
      if (key !== undefined) {
        const first = seen.get(key);
        if (first !== undefined) {
          this.issues.add(
            `${p}.key`,
            `Key ${quote(key)} is already used by knowledge[${first}]`
          );
          return;
        }
        seen.set(key, i);
      }
      if (key !== undefined && title !== undefined && content !== undefined) {
        out.push({ key, title, content });
      }
    });
    return out;
  }

  answers(v: unknown): BrainAnswer[] | undefined {
    const L = BUNDLE_LIMITS;
    const arr = this.list(v, 'answers', 1, L.answers);
    if (!arr) return undefined;
    const out: BrainAnswer[] = [];
    const seen = new Map<string, number>();
    arr.forEach((raw, i) => {
      const p = `answers[${i}]`;
      const o = this.item(raw, p, ANSWER_KEYS);
      if (!o) return;
      let ref = this.pattern(
        o.ref,
        `${p}.ref`,
        ANSWER_REF_RE,
        'ref (2 to 5 capital letters, a dash, then up to 5 digits, e.g. KB-001)'
      );
      if (ref !== undefined && ref.startsWith(RESERVED_ANSWER_REF_PREFIX)) {
        this.issues.add(
          `${p}.ref`,
          `Refs starting with ${RESERVED_ANSWER_REF_PREFIX} belong to the CRM's own learned answers; use another prefix`
        );
        ref = undefined;
      }
      if (ref !== undefined) {
        const first = seen.get(ref);
        if (first !== undefined) {
          this.issues.add(
            `${p}.ref`,
            `Ref ${quote(ref)} is already used by answers[${first}]`
          );
          ref = undefined;
        } else {
          seen.set(ref, i);
        }
      }
      const audience = this.oneOf<AnswerAudience>(
        o.audience,
        `${p}.audience`,
        ANSWER_AUDIENCES
      );
      const category = this.str(o.category, `${p}.category`, {
        min: 0,
        max: L.answerCategoryChars,
      });
      const question = this.str(o.question, `${p}.question`, {
        min: 1,
        max: L.answerQuestionChars,
      });
      const answerEn = this.str(o.answer_en, `${p}.answer_en`, {
        min: 0,
        max: L.answerTextChars,
      });
      const answerAr = this.nullableStr(
        o.answer_ar,
        `${p}.answer_ar`,
        L.answerTextChars
      );
      const handoffAfter = this.bool(o.handoff_after, `${p}.handoff_after`);
      const status = this.oneOf<BrainAnswerStatus>(
        o.status,
        `${p}.status`,
        BRAIN_ANSWER_STATUSES
      );
      const source = this.nullableStr(
        o.source,
        `${p}.source`,
        L.answerSourceChars
      );
      const notes = this.nullableStr(o.notes, `${p}.notes`, L.answerNotesChars);

      if (status === 'approved') {
        if (answerEn === '') {
          this.issues.add(
            `${p}.answer_en`,
            'An approved answer needs an English answer; write one or set status to draft'
          );
        } else if (answerEn !== undefined && TO_CONFIRM_RE.test(answerEn)) {
          this.issues.add(
            `${p}.answer_en`,
            'An approved answer still holds a "[to confirm" placeholder; fill it in or set status to to_confirm'
          );
        }
        if (typeof answerAr === 'string' && TO_CONFIRM_RE.test(answerAr)) {
          this.issues.add(
            `${p}.answer_ar`,
            'An approved answer still holds a "[to confirm" placeholder; fill it in or set status to to_confirm'
          );
        }
      }

      if (
        ref !== undefined &&
        audience !== undefined &&
        category !== undefined &&
        question !== undefined &&
        answerEn !== undefined &&
        answerAr !== undefined &&
        handoffAfter !== undefined &&
        status !== undefined &&
        source !== undefined &&
        notes !== undefined
      ) {
        out.push({
          ref,
          audience,
          category,
          question,
          answer_en: answerEn,
          answer_ar: answerAr,
          handoff_after: handoffAfter,
          status,
          source,
          notes,
        });
      }
    });
    return out;
  }

  stringList(
    v: unknown,
    path: string,
    max: number,
    itemMax: number
  ): string[] | undefined {
    const arr = this.list(v, path, 0, max);
    if (!arr) return undefined;
    const out: string[] = [];
    let ok = true;
    arr.forEach((item, i) => {
      const s = this.str(item, `${path}[${i}]`, { min: 1, max: itemMax });
      if (s === undefined) ok = false;
      else out.push(s);
    });
    return ok ? out : undefined;
  }

  tests(v: unknown): BrainTests | undefined {
    const L = BUNDLE_LIMITS;
    const o = this.item(v, 'tests', TESTS_KEYS);
    if (!o) return undefined;

    let handoffFlags: string[] | undefined;
    const flags = this.list(
      o.handoff_flags,
      'tests.handoff_flags',
      0,
      L.handoffFlags
    );
    if (flags) {
      handoffFlags = [];
      for (const [i, f] of flags.entries()) {
        const s = this.pattern(
          f,
          `tests.handoff_flags[${i}]`,
          TEST_FLAG_RE,
          'flag (lowercase letters and underscores, up to 40)'
        );
        if (s === undefined) handoffFlags = undefined;
        else handoffFlags?.push(s);
      }
    }

    const arr = this.list(o.cases, 'tests.cases', 0, L.testCases);
    let cases: BrainTestCase[] | undefined;
    if (arr) {
      cases = [];
      const seen = new Map<string, number>();
      arr.forEach((raw, i) => {
        const c = this.testCase(raw, `tests.cases[${i}]`, seen, i);
        if (c) cases?.push(c);
      });
    }
    if (!handoffFlags || !cases) return undefined;
    return { handoff_flags: handoffFlags, cases };
  }

  testCase(
    raw: unknown,
    p: string,
    seen: Map<string, number>,
    index: number
  ): BrainTestCase | undefined {
    const L = BUNDLE_LIMITS;
    const o = this.item(raw, p, TEST_CASE_KEYS);
    if (!o) return undefined;
    let id = this.pattern(
      o.id,
      `${p}.id`,
      TEST_ID_RE,
      'test id (T followed by 3 to 5 digits, e.g. T001)'
    );
    if (id !== undefined) {
      const first = seen.get(id);
      if (first !== undefined) {
        this.issues.add(
          `${p}.id`,
          `Test id ${quote(id)} is already used by tests.cases[${first}]`
        );
        id = undefined;
      } else {
        seen.set(id, index);
      }
    }
    const category = this.str(o.category, `${p}.category`, {
      min: 1,
      max: L.testCategoryChars,
    });
    const severity = this.oneOf(o.severity, `${p}.severity`, SEVERITIES);
    const language = this.str(o.language, `${p}.language`, {
      min: 1,
      max: L.testLanguageChars,
    });
    const context = this.str(o.context, `${p}.context`, {
      min: 0,
      max: L.testContextChars,
    });
    const message = this.str(o.client_message, `${p}.client_message`, {
      min: 1,
      max: L.testMessageChars,
    });
    const expected = this.stringList(
      o.expected,
      `${p}.expected`,
      L.testListItems,
      L.testListItemChars
    );
    const forbidden = this.stringList(
      o.forbidden,
      `${p}.forbidden`,
      L.testListItems,
      L.testListItemChars
    );
    const flag =
      o.expected_flag === null
        ? null
        : this.pattern(
            o.expected_flag,
            `${p}.expected_flag`,
            TEST_FLAG_RE,
            'flag (lowercase letters and underscores, up to 40)'
          );
    if (
      id === undefined ||
      category === undefined ||
      severity === undefined ||
      language === undefined ||
      context === undefined ||
      message === undefined ||
      expected === undefined ||
      forbidden === undefined ||
      flag === undefined
    ) {
      return undefined;
    }
    return {
      id,
      category,
      severity,
      language,
      context,
      client_message: message,
      expected,
      forbidden,
      expected_flag: flag,
    };
  }

  bundle(value: unknown): BrainBundle | undefined {
    if (!isObj(value)) {
      this.issues.add('', 'The bundle must be a JSON object');
      return undefined;
    }
    this.onlyKeys(value, TOP_KEYS, '');
    if (value.format !== BUNDLE_FORMAT) {
      this.issues.add('format', `Must be "${BUNDLE_FORMAT}"`);
    }
    if (value.version !== BUNDLE_VERSION) {
      this.issues.add(
        'version',
        `Must be ${BUNDLE_VERSION}; this CRM reads bundle version ${BUNDLE_VERSION} only`
      );
    }
    const out: BrainBundle = { format: BUNDLE_FORMAT, version: BUNDLE_VERSION };
    if (value.bot !== undefined) out.bot = this.bot(value.bot);
    if (value.partner_banks !== undefined) {
      out.partner_banks = this.partnerBanks(value.partner_banks);
    }
    if (value.knowledge !== undefined) {
      out.knowledge = this.knowledge(value.knowledge);
    }
    if (value.answers !== undefined) out.answers = this.answers(value.answers);
    if (value.tests !== undefined) out.tests = this.tests(value.tests);
    return out;
  }
}

/**
 * Strictly validate a parsed bundle. Never throws. On success the
 * returned bundle is a fresh, normalized object (trimmed strings,
 * empty optional texts as null); the input is never returned.
 */
export function validateBundle(
  value: unknown,
  opts: { bankCodes: ReadonlySet<string> }
): ValidateBundleResult {
  try {
    const v = new Validator(opts.bankCodes);
    const bundle = v.bundle(value);
    if (v.issues.total > 0 || !bundle) {
      return { ok: false, issues: v.issues.list() };
    }
    return { ok: true, bundle };
  } catch {
    // Defensive: a hostile value (a throwing getter, a Proxy) must not
    // escape as an exception from a function documented never to throw.
    return {
      ok: false,
      issues: [{ path: '', message: 'The bundle could not be read' }],
    };
  }
}
