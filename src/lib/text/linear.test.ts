/**
 * The gate against super-linear text work: every function that reads
 * outside text, on the strings that made the old patterns backtrack, at
 * WhatsApp's 65,536 characters. The old code took seconds on these.
 */
import { describe, expect, it } from 'vitest';
import {
  ANALYSIS_MAX,
  analysisText,
  boundStoredText,
  emailSpans,
  SpanSet,
  STORED_TEXT_MAX,
} from './linear';
import { parseCsatReply } from '@/lib/cases/csat';
import { isStopWord } from '@/lib/desk/digest';
import { normaliseReplyText, parseOrdinal } from '@/lib/flows/typed-reply';
import { normalizeKeyword } from '@/lib/journeys/engine';
import { redact as memoryRedact } from '@/lib/memory/redact';
import { tokenizeSensitive } from '@/lib/vault/tokenize';
import { redactClipped } from '@/lib/typesafe/checks/common';
import {
  containsRawIdentifier,
  maskLongRuns,
  redact,
} from '@/lib/typesafe/redact';
import { cutOnToken, matchView } from './disguise';

const N = 65_536;
const fill = (unit: string, before = '', after = '') =>
  before +
  unit.repeat(
    Math.max(1, Math.floor((N - before.length - after.length) / unit.length))
  ) +
  after;

const PUMPS: ReadonlyArray<readonly [string, string]> = (
  [
    ['!', 'a', 'a'],
    [' ', 'a', 'a'],
    ['\t', 'a', 'a'],
    ['\t', 'option', 'x'],
    ['⭐', '5', 'a'],
    ['⭐ ', '5', 'a'],
    ['a', '', ''],
    ['-', '', ''],
    ['.', 'a', '@'],
    ['a@', '', ''],
    ['a.', 'a@', '1'],
    ['a@b.co ', '', ''],
    [' ', 'account', 'x'],
    ['\t', 'a/c\t', 'x'],
    ['a/c\t', '', ''],
    ['1', 'account ', 'x'],
    ['1 ', '', 'x'],
    ['1 ', '+1 ', 'x'],
    ['+1-1', '', ''],
    ['+111111111111111', '', ''],
    ['\t', 'حساب رقم', '0x'],
    ['\t', 'passport', 'x'],
    ['TL-', '', ' '],
    ['رخصة', '', ' '],
    ['sرمز', '', ' '],
    ['رمز ', '', ''],
    ['no', 'رمز', ' '],
    ['no ', 'رقم الحساب ', 'x'],
    ['AE12', '', ''],
    ['784 ', '', ''],
    ['01.01.2026 ', '', ''],
    ['1 aed ', '', ''],
    ['+971501234567 ', '', ''],
    ['4111 1111 1111 1111 ', '', ''],
    ['+4111 1111 1111 1111, ', '', ''],
    ['(1', '', ''],
    ['1|·_', '', 'x'],
    ['7!!!!!', '', ''],
    ['1, ', '', 'x'],
    ['1,111', '', 'x'],
    ['1 111 ', 'aed ', ' aed'],
    ['licence 1 ', '', ''],
    ['1️⃣', '', ''],
    ['ﷺ', '', ''],
  ] as const
).map(([u, b, a]) => [
  `${JSON.stringify(b)} + ${JSON.stringify(u)}… + ${JSON.stringify(a)}`,
  // NFKC turns this one into 18 characters each; callers cap the text.
  u === 'ﷺ' ? u.repeat(ANALYSIS_MAX) : fill(u, b, a),
]);

const vault = {
  put: async () => ({ token: 'tok_0123456789abcdef', deduped: false }),
};
const ctx = {
  workspace: 'w',
  subject: { type: 'contact', id: 'c' },
  actor: 'a',
} as unknown as Parameters<typeof tokenizeSensitive>[1];

const TARGETS: ReadonlyArray<
  readonly [string, (t: string) => unknown, string?]
> = [
  ['csat', parseCsatReply],
  ['digest stop', isStopWord],
  ['flow answer', normaliseReplyText],
  ['flow ordinal', parseOrdinal],
  ['journey keyword', normalizeKeyword],
  ['typesafe redact', redact],
  ['typesafe leak check', containsRawIdentifier],
  ['long runs', (t) => maskLongRuns(t, '[ID]')],
  ['redactClipped', (t) => redactClipped(t, 4000)],
  ['matching view', matchView],
  [
    'cut on a token',
    (t) => [cutOnToken(t, 4000), cutOnToken(t, 4000, true)],
  ],
  ['memory redact', memoryRedact],
  ['vault tokenize', (t) => tokenizeSensitive(t, ctx, vault)],
];

describe('65,536 characters never hold the event loop', () => {
  for (const [name, fn] of TARGETS) {
    it(
      name,
      async () => {
        const slow: string[] = [];
        for (const [label, text] of PUMPS) {
          // Linear work costs what its length costs (a character NFKC
          // turns into 18 is 18 characters); the best of two runs, so a
          // busy machine does not fail it.
          let best = Infinity;
          for (let i = 0; i < 2 && best >= 1_000; i++) {
            const t0 = performance.now();
            await fn(text);
            best = Math.min(best, performance.now() - t0);
          }
          if (best >= 1_000) slow.push(`${label}: ${Math.round(best)} ms`);
          if (best > 3000) break;
        }
        expect(slow).toEqual([]);
      },
      60_000
    );
  }

  it('the CSAT parser at its own length limit', () => {
    for (const t of [
      '5' + '⭐'.repeat(1000) + 'a',
      '⭐'.repeat(1015) + 'a',
      '٥' + '★'.repeat(1015) + '\u0001',
    ]) {
      const t0 = performance.now();
      expect(parseCsatReply(t)).toBeNull();
      expect(performance.now() - t0).toBeLessThan(250);
    }
  });
});

describe('the bounds are beyond real text', () => {
  it('ratings', () => {
    expect(parseCsatReply('5' + '⭐'.repeat(20) + ', great')?.score).toBe(5);
    expect(parseCsatReply('5' + '⭐'.repeat(200))?.score).toBe(5);
    expect(parseCsatReply('⭐⭐⭐⭐⭐ great')?.score).toBe(5);
    expect(parseCsatReply('⭐'.repeat(6))).toBeNull();
    expect(parseCsatReply('⭐'.repeat(60))).toBeNull();
  });
  it('stop words', () => {
    expect(isStopWord('STOP!!!')).toBe(true);
    expect(isStopWord('توقف ؟')).toBe(true);
    expect(isStopWord('stop' + ' '.repeat(9000) + 'x')).toBe(false);
  });
  it('labels followed by long runs are still redacted', () => {
    const sp = ' '.repeat(300);
    expect(redact(`account${sp}no${sp}:${sp}12345678`).text).not.toContain(
      '12345678'
    );
    expect(redact(`passport${sp}no${sp}Z 1234567`).text).not.toContain(
      '1234567'
    );
    expect(redact(`TL ${'A'.repeat(150)}1234`).text).not.toContain('1234');
    const otp = memoryRedact(`otp ${'a'.repeat(64)} 4821`);
    expect(otp.ok && otp.text).not.toContain('4821');
  });
  it('e-mails glued to one another are all masked', () => {
    const t = 'a@b.co1c@d.com, é@x.com 𝒶@y.org';
    expect(redact('a@b.co1c@d.com').text).toBe('[EMAIL][EMAIL]');
    const r = memoryRedact(t);
    expect(r.ok && r.text).toBe('[EMAIL][EMAIL], [EMAIL] [EMAIL]');
  });
  it('finds what the e-mail regex finds', () => {
    const re = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
    const alphabet = 'ab1.-_@ @.';
    let seed = 7;
    for (let k = 0; k < 4000; k++) {
      let t = '';
      for (let i = 0; i < 24; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        t += alphabet[(seed >> 16) % alphabet.length];
      }
      expect(
        emailSpans(
          t,
          /^[A-Za-z0-9._%+-]$/,
          /[A-Za-z0-9.-]+\.[A-Za-z]{2,}/y
        ).map(([s, e]) => t.slice(s, e))
      ).toEqual(t.match(re) ?? []);
    }
  });
});

describe('caps', () => {
  it('analysisText keeps 8,000 and never half a pair', () => {
    expect(analysisText(null)).toBe('');
    expect(analysisText('stop')).toBe('stop');
    expect(analysisText('a'.repeat(N))).toHaveLength(ANALYSIS_MAX);
    const t = analysisText('a'.repeat(ANALYSIS_MAX - 1) + '😀');
    expect(t).toBe('a'.repeat(ANALYSIS_MAX - 1));
  });
  it('boundStoredText leaves what WhatsApp allows', () => {
    const full = 'a'.repeat(STORED_TEXT_MAX);
    expect(boundStoredText(full)).toBe(full);
    expect(boundStoredText(null)).toBeNull();
    const cut = boundStoredText(full + 'b');
    expect(cut).toHaveLength(STORED_TEXT_MAX);
    expect(cut.endsWith('a…')).toBe(true);
  });
  it('SpanSet answers as a plain list would', () => {
    const set = new SpanSet<{ start: number; end: number }>();
    for (const start of [20, 0, 10]) set.add({ start, end: start + 5 });
    expect(set.list.map((s) => s.start)).toEqual([0, 10, 20]);
    expect(set.overlaps(5, 10)).toBe(false);
    expect(set.overlaps(4, 11)).toBe(true);
    expect(set.inside(4, 11).map((s) => s.start)).toEqual([0, 10]);
    set.replace({ start: 4, end: 21 });
    expect(set.list.map((s) => [s.start, s.end])).toEqual([[4, 21]]);
  });
});
