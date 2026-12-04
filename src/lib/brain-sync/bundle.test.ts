import { describe, expect, it } from 'vitest';

import {
  MAX_BUNDLE_ISSUES,
  bundleSections,
  catalogueBankCodes,
  knowledgeSourceHash,
  parseSidecar,
  sha256Hex,
  validateBundle,
} from './bundle';
import { BUNDLE_FORMAT, type BrainBundle, type BundleIssue } from './types';

const bankCodes = catalogueBankCodes();

function answer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ref: 'KB-001',
    audience: 'prospective_client',
    category: 'Eligibility',
    question: 'Who can apply?',
    answer_en: 'Any UAE company with a trade licence.',
    answer_ar: 'أي شركة إماراتية لديها رخصة تجارية.',
    handoff_after: false,
    status: 'approved',
    source: 'Credit policy 2026',
    notes: null,
    ...over,
  };
}

function testCase(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'T001',
    category: 'eligibility',
    severity: 'hard',
    language: 'en',
    context: '',
    client_message: 'Can a freelancer apply?',
    expected: ['trade licence'],
    forbidden: ['guaranteed approval'],
    expected_flag: null,
    ...over,
  };
}

function full(): Record<string, unknown> {
  return {
    format: BUNDLE_FORMAT,
    version: 1,
    bot: {
      system_prompt: 'You are Taamul Credit.',
      strict_grounding: true,
      handoff_message: 'A colleague will reply shortly.',
      escalation_keywords: ['complaint', 'lawyer'],
      sensitive_data_reply: 'Please do not send card numbers here.',
    },
    partner_banks: ['MASHREQ', 'WIO'],
    knowledge: [
      { key: 'eligibility', title: 'Eligibility', content: 'Rules...' },
      { key: 'fees-2026', title: 'Fees', content: 'Fee table...' },
    ],
    answers: [answer(), answer({ ref: 'KB-002', status: 'draft' })],
    tests: {
      handoff_flags: ['human_needed'],
      cases: [
        testCase(),
        testCase({ id: 'T002', expected_flag: 'human_needed' }),
      ],
    },
  };
}

function issuesOf(value: unknown): BundleIssue[] {
  const r = validateBundle(value, { bankCodes });
  if (r.ok) throw new Error('expected the bundle to be refused');
  return r.issues;
}

function okBundle(value: unknown): BrainBundle {
  const r = validateBundle(value, { bankCodes });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.bundle;
}

function paths(value: unknown): string[] {
  return issuesOf(value).map((i) => i.path);
}

describe('validateBundle: bot.escalation_message (396)', () => {
  it('accepts a trimmed line up to the hand-off message limit', () => {
    const b = okBundle({
      format: BUNDLE_FORMAT,
      version: 1,
      bot: { escalation_message: `  ${'x'.repeat(1000)}  ` },
    });
    expect(b.bot?.escalation_message).toBe('x'.repeat(1000));
  });

  it('refuses a blank, an over-long and a non-string line', () => {
    for (const v of ['   ', 'x'.repeat(1001), 5, null]) {
      expect(
        paths({
          format: BUNDLE_FORMAT,
          version: 1,
          bot: { escalation_message: v },
        })
      ).toEqual(['bot.escalation_message']);
    }
  });
});

describe('validateBundle: accepted bundles', () => {
  it('accepts a minimal bundle', () => {
    const b = okBundle({ format: BUNDLE_FORMAT, version: 1 });
    expect(b).toEqual({ format: BUNDLE_FORMAT, version: 1 });
  });

  it('accepts a full bundle and returns a new object', () => {
    const input = full();
    const b = okBundle(input);
    expect(b).not.toBe(input);
    expect(b).toEqual(input);
    expect(b.answers?.[0]).not.toBe((input.answers as unknown[])[0]);
  });

  it('accepts an empty bot object, empty keyword and test lists', () => {
    const b = okBundle({
      format: BUNDLE_FORMAT,
      version: 1,
      bot: { escalation_keywords: [] },
      tests: { handoff_flags: [], cases: [] },
    });
    expect(b.bot).toEqual({ escalation_keywords: [] });
    expect(b.tests).toEqual({ handoff_flags: [], cases: [] });
  });

  it('accepts an empty category, answer_en (not approved) and context', () => {
    const b = okBundle({
      format: BUNDLE_FORMAT,
      version: 1,
      answers: [answer({ category: '', answer_en: '', status: 'draft' })],
      tests: { handoff_flags: [], cases: [testCase({ context: '' })] },
    });
    expect(b.answers?.[0].answer_en).toBe('');
  });

  it('counts limits in code points, not UTF-16 units', () => {
    // 1,000 emoji = 2,000 UTF-16 units but 1,000 code points.
    const b = okBundle({
      format: BUNDLE_FORMAT,
      version: 1,
      bot: { handoff_message: '😀'.repeat(1000) },
    });
    expect(b.bot?.handoff_message).toHaveLength(2000);
  });
});

describe('validateBundle: normalization', () => {
  it('trims every string and turns empty optional texts into null', () => {
    const b = okBundle({
      format: BUNDLE_FORMAT,
      version: 1,
      bot: { system_prompt: '  hi  ', escalation_keywords: [' refund '] },
      partner_banks: [' WIO '],
      knowledge: [{ key: ' fees ', title: ' Fees ', content: '\nx\n' }],
      answers: [
        answer({
          ref: ' KB-009 ',
          audience: ' existing_client ',
          question: '  Q?  ',
          answer_ar: '   ',
          source: '',
          notes: ' \n ',
          status: ' draft ',
        }),
      ],
      tests: {
        handoff_flags: [' human_needed '],
        cases: [
          testCase({
            id: ' T010 ',
            expected: [' a '],
            expected_flag: ' human_needed ',
          }),
        ],
      },
    });
    expect(b.bot).toEqual({
      system_prompt: 'hi',
      escalation_keywords: ['refund'],
    });
    expect(b.partner_banks).toEqual(['WIO']);
    expect(b.knowledge).toEqual([{ key: 'fees', title: 'Fees', content: 'x' }]);
    expect(b.answers?.[0]).toMatchObject({
      ref: 'KB-009',
      audience: 'existing_client',
      question: 'Q?',
      answer_ar: null,
      source: null,
      notes: null,
      status: 'draft',
    });
    expect(b.tests?.handoff_flags).toEqual(['human_needed']);
    expect(b.tests?.cases[0]).toMatchObject({
      id: 'T010',
      expected: ['a'],
      expected_flag: 'human_needed',
    });
  });

  it('checks a limit after trimming', () => {
    okBundle({
      format: BUNDLE_FORMAT,
      version: 1,
      bot: { handoff_message: `  ${'x'.repeat(1000)}  ` },
    });
  });
});

describe('validateBundle: refusals', () => {
  it('refuses a non-object', () => {
    expect(paths([])).toEqual(['']);
    expect(paths('x')).toEqual(['']);
    expect(paths(null)).toEqual(['']);
  });

  it('refuses a wrong or missing format and version', () => {
    expect(paths({ format: 'other', version: 1 })).toEqual(['format']);
    expect(paths({ format: BUNDLE_FORMAT, version: 2 })).toEqual(['version']);
    expect(paths({ format: BUNDLE_FORMAT, version: '1' })).toEqual(['version']);
    expect(paths({})).toEqual(['format', 'version']);
  });

  it('refuses an unknown top-level key', () => {
    expect(paths({ ...full(), extra: 1 })).toEqual(['extra']);
  });

  it('refuses an unknown bot key', () => {
    const b = full();
    (b.bot as Record<string, unknown>).temperature = 0.2;
    expect(paths(b)).toEqual(['bot.temperature']);
  });

  it('refuses unknown item keys in knowledge, answers and test cases', () => {
    const b = full();
    (b.knowledge as Record<string, unknown>[])[0].tags = [];
    (b.answers as Record<string, unknown>[])[1].priority = 1;
    (
      (b.tests as Record<string, unknown[]>).cases[0] as Record<string, unknown>
    ).x = 1;
    (b.tests as Record<string, unknown>).y = 1;
    expect(paths(b)).toEqual([
      'knowledge[0].tags',
      'answers[1].priority',
      'tests.y',
      'tests.cases[0].x',
    ]);
  });

  it('refuses a missing item field', () => {
    const a = answer();
    delete a.notes;
    expect(paths({ format: BUNDLE_FORMAT, version: 1, answers: [a] })).toEqual([
      'answers[0].notes',
    ]);
  });

  it('refuses over-limit strings', () => {
    const issues = issuesOf({
      format: BUNDLE_FORMAT,
      version: 1,
      bot: { system_prompt: 'x'.repeat(20_001) },
      knowledge: [{ key: 'k', title: 't'.repeat(201), content: 'c' }],
      answers: [
        answer({ question: 'q'.repeat(1001), notes: 'n'.repeat(2001) }),
      ],
    });
    expect(issues.map((i) => i.path)).toEqual([
      'bot.system_prompt',
      'knowledge[0].title',
      'answers[0].question',
      'answers[0].notes',
    ]);
    expect(issues[0].message).toMatch(/20,001 characters.*20,000/);
  });

  it('refuses empty required strings', () => {
    expect(
      paths({
        format: BUNDLE_FORMAT,
        version: 1,
        bot: { handoff_message: '   ' },
        knowledge: [{ key: 'k', title: 't', content: ' ' }],
      })
    ).toEqual(['bot.handoff_message', 'knowledge[0].content']);
  });

  it('refuses bad key, ref, id and flag patterns', () => {
    expect(
      paths({
        format: BUNDLE_FORMAT,
        version: 1,
        knowledge: [{ key: 'Fees', title: 't', content: 'c' }],
        answers: [answer({ ref: 'kb-1' })],
        tests: {
          handoff_flags: ['Human-Needed'],
          cases: [testCase({ id: 'T1', expected_flag: 'bad flag' })],
        },
      })
    ).toEqual([
      'knowledge[0].key',
      'answers[0].ref',
      'tests.handoff_flags[0]',
      'tests.cases[0].id',
      'tests.cases[0].expected_flag',
    ]);
  });

  it('refuses an LRN- ref', () => {
    const issues = issuesOf({
      format: BUNDLE_FORMAT,
      version: 1,
      answers: [answer({ ref: 'LRN-12' })],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].path).toBe('answers[0].ref');
    expect(issues[0].message).toContain('LRN-');
  });

  it('refuses duplicate keys, refs and test ids', () => {
    const issues = issuesOf({
      format: BUNDLE_FORMAT,
      version: 1,
      knowledge: [
        { key: 'fees', title: 't', content: 'c' },
        { key: 'fees', title: 't2', content: 'c2' },
      ],
      answers: [answer(), answer({ ref: ' KB-001 ' })],
      tests: { handoff_flags: [], cases: [testCase(), testCase()] },
    });
    expect(issues.map((i) => i.path)).toEqual([
      'knowledge[1].key',
      'answers[1].ref',
      'tests.cases[1].id',
    ]);
    expect(issues[0].message).toContain('knowledge[0]');
  });

  it('refuses duplicate banks and duplicate keywords ignoring case', () => {
    expect(
      paths({
        format: BUNDLE_FORMAT,
        version: 1,
        bot: { escalation_keywords: ['Refund', 'refund ', 'other'] },
        partner_banks: ['WIO', 'MASHREQ', ' WIO'],
      })
    ).toEqual(['bot.escalation_keywords[1]', 'partner_banks[2]']);
  });

  it('refuses an unknown bank code, naming it', () => {
    const issues = issuesOf({
      format: BUNDLE_FORMAT,
      version: 1,
      partner_banks: ['MASHREQ', 'NOPEBANK', 'wio'],
    });
    expect(issues.map((i) => i.path)).toEqual([
      'partner_banks[1]',
      'partner_banks[2]',
    ]);
    expect(issues[0].message).toContain('"NOPEBANK"');
  });

  it('refuses an empty or over-long partner bank list', () => {
    expect(
      paths({ format: BUNDLE_FORMAT, version: 1, partner_banks: [] })
    ).toEqual(['partner_banks']);
    const many = Array.from({ length: 31 }, () => 'WIO');
    expect(
      paths({ format: BUNDLE_FORMAT, version: 1, partner_banks: many })
    ).toEqual(['partner_banks']);
  });

  it('refuses approved answers with a placeholder or no English answer', () => {
    const issues = issuesOf({
      format: BUNDLE_FORMAT,
      version: 1,
      answers: [
        answer({ ref: 'KB-001', answer_en: 'Fee is [ To confirm ] AED' }),
        answer({ ref: 'KB-002', answer_ar: 'الرسوم [to confirm]' }),
        answer({ ref: 'KB-003', answer_en: '   ' }),
        // The same texts are fine while not approved.
        answer({
          ref: 'KB-004',
          answer_en: '[to confirm]',
          status: 'to_confirm',
        }),
        answer({ ref: 'KB-005', answer_en: '', status: 'draft' }),
      ],
    });
    expect(issues.map((i) => i.path)).toEqual([
      'answers[0].answer_en',
      'answers[1].answer_ar',
      'answers[2].answer_en',
    ]);
  });

  it('refuses empty knowledge and answers arrays', () => {
    expect(
      paths({ format: BUNDLE_FORMAT, version: 1, knowledge: [], answers: [] })
    ).toEqual(['knowledge', 'answers']);
  });

  it('refuses wrong types', () => {
    expect(
      paths({
        format: BUNDLE_FORMAT,
        version: 1,
        bot: { strict_grounding: 'yes', escalation_keywords: 'a,b' },
        partner_banks: 'WIO',
        knowledge: [null],
        answers: [
          answer({
            handoff_after: 1,
            audience: 'everyone',
            status: 'live',
            answer_ar: 5,
          }),
        ],
        tests: {
          handoff_flags: [],
          cases: [testCase({ severity: 'soft', expected: [1] })],
        },
      })
    ).toEqual([
      'bot.strict_grounding',
      'bot.escalation_keywords',
      'partner_banks',
      'knowledge[0]',
      'answers[0].audience',
      'answers[0].answer_ar',
      'answers[0].handoff_after',
      'answers[0].status',
      'tests.cases[0].severity',
      'tests.cases[0].expected[0]',
    ]);
  });

  it('refuses a bot or tests that is not an object', () => {
    expect(
      paths({ format: BUNDLE_FORMAT, version: 1, bot: [], tests: 'x' })
    ).toEqual(['bot', 'tests']);
  });

  it('refuses over-limit test lists', () => {
    const issues = paths({
      format: BUNDLE_FORMAT,
      version: 1,
      tests: {
        handoff_flags: Array.from({ length: 51 }, () => 'a'),
        cases: [testCase({ forbidden: Array.from({ length: 31 }, () => 'x') })],
      },
    });
    expect(issues).toEqual(['tests.handoff_flags', 'tests.cases[0].forbidden']);
  });

  it('does not echo a long value in a message', () => {
    const long = 'Z'.repeat(5000);
    const [issue] = issuesOf({
      format: BUNDLE_FORMAT,
      version: 1,
      partner_banks: [long],
    });
    expect(issue.message.length).toBeLessThan(120);
  });

  it('caps the issue list at 50 plus one "and N more"', () => {
    const answers = Array.from({ length: 60 }, (_, i) =>
      answer({ ref: `KB-${i + 1}`, audience: 'nobody' })
    );
    const issues = issuesOf({ format: BUNDLE_FORMAT, version: 1, answers });
    expect(issues).toHaveLength(MAX_BUNDLE_ISSUES + 1);
    expect(issues[MAX_BUNDLE_ISSUES]).toEqual({
      path: '',
      message: 'and 10 more issues',
    });
  });

  it('never throws on a hostile value', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('boom');
        },
      }
    );
    expect(validateBundle(hostile, { bankCodes }).ok).toBe(false);
  });
});

describe('bundleSections', () => {
  it('lists present bot keys in BOT_FIELDS order, then the sections', () => {
    const b = okBundle(full());
    expect(bundleSections(b)).toEqual([
      'system_prompt',
      'strict_grounding',
      'handoff_message',
      'escalation_keywords',
      'sensitive_data_reply',
      'partner_banks',
      'knowledge',
      'answers',
      'tests',
    ]);
  });

  it('lists only what is present', () => {
    const b = okBundle({
      format: BUNDLE_FORMAT,
      version: 1,
      bot: { sensitive_data_reply: 'x', strict_grounding: false },
      answers: [answer()],
    });
    expect(bundleSections(b)).toEqual([
      'strict_grounding',
      'sensitive_data_reply',
      'answers',
    ]);
    expect(bundleSections({ format: BUNDLE_FORMAT, version: 1 })).toEqual([]);
  });
});

describe('hashes and sidecar', () => {
  it('sha256Hex matches known vectors for strings and bytes', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  it('parseSidecar reads sha256sum output and lowercases it', () => {
    const hex =
      'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD';
    expect(parseSidecar(`${hex}  crm-bundle.json\n`)).toBe(hex.toLowerCase());
    expect(parseSidecar(`  ${hex.toLowerCase()}\n`)).toBe(hex.toLowerCase());
  });

  it('parseSidecar refuses anything that is not 64 hex characters first', () => {
    expect(parseSidecar('')).toBeNull();
    expect(parseSidecar('abc  crm-bundle.json')).toBeNull();
    expect(parseSidecar(`${'g'.repeat(64)}  x`)).toBeNull();
    expect(parseSidecar(`${'a'.repeat(65)}  x`)).toBeNull();
    expect(parseSidecar(`crm-bundle.json ${'a'.repeat(64)}`)).toBeNull();
  });

  // Expected values from `printf 'a\nb' | md5sum` and
  // `printf 'سؤال\nجواب البنك' | md5sum` (UTF-8, as Postgres md5 sees it).
  it('knowledgeSourceHash equals md5 of title, newline, content', () => {
    expect(knowledgeSourceHash({ title: 'a', content: 'b' })).toBe(
      '8cdeb44417f3c26826595d5820cf5700'
    );
    expect(knowledgeSourceHash({ title: 'سؤال', content: 'جواب البنك' })).toBe(
      'f526645267402573bfd2fc2d9d3c9dd2'
    );
  });

  it('catalogueBankCodes holds the 24 catalogue codes', () => {
    expect(bankCodes.size).toBe(24);
    expect(bankCodes.has('MASHREQ')).toBe(true);
    expect(bankCodes.has('BOB')).toBe(true);
  });
});
