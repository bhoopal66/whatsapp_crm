import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ADJUSTMENTS,
  BAND_HIGH_FROM,
  BAND_MEDIUM_FROM,
  CONVERSION_MAX_TURNS,
  FACTOR_CODES,
  QUIET_DAYS,
  UNANSWERED_DAYS,
} from './constants';
import {
  ARABIC_PLACEHOLDER,
  blend,
  buildTranscript,
  capTranscript,
  CONVERSION_MAX_TOTAL_CHARS,
  caseStateOf,
  lastMessages,
  messageText,
  needsTranslation,
  pickTurns,
  type TaamulSignals,
  type TranscriptMessage,
} from './taamul';
import { bandOf } from './view';

const NOW = new Date('2026-12-01T12:00:00Z');
const daysAgo = (d: number) =>
  new Date(NOW.getTime() - d * 86_400_000).toISOString();

function msg(
  over: Partial<TranscriptMessage> & { id?: string } = {}
): TranscriptMessage {
  return {
    id: over.id ?? 'm1',
    sender_type: 'customer',
    content_type: 'text',
    content_text: 'hello',
    created_at: daysAgo(1),
    ...over,
  };
}

const NONE: TaamulSignals = {
  optedOut: false,
  doNotContact: false,
  bankChosen: false,
  documents: 0,
  caseState: null,
  caseId: null,
  lastCustomerAt: daysAgo(1),
  lastOursAt: daysAgo(1),
};

describe('the adjustments table (docs/conversion-chance.md repeats it)', () => {
  it('is pinned', () => {
    expect(ADJUSTMENTS).toEqual({
      documents: 10,
      bankChosen: 5,
      quiet: -15,
      unanswered: -5,
      submittedFloor: 50,
      approvedFloor: 90,
      declinedCap: 10,
      withdrawnCap: 10,
      optedOutCap: 5,
      doNotContactCap: 5,
    });
    expect([
      BAND_MEDIUM_FROM,
      BAND_HIGH_FROM,
      QUIET_DAYS,
      UNANSWERED_DAYS,
    ]).toEqual([30, 60, 14, 3]);
    expect(CONVERSION_MAX_TURNS).toBe(60);
  });

  it('is the table the operator docs show', () => {
    const doc = readFileSync(
      join(process.cwd(), 'docs/conversion-chance.md'),
      'utf8'
    );
    // Table rows as [rule, effect], whatever padding prettier gives them.
    const rows = new Map(
      doc
        .split('\n')
        .filter((l) => l.startsWith('|'))
        .map((l) => l.split('|').map((c) => c.trim()))
        .map((c) => [c[1], c[2]] as const)
    );
    expect(rows.get('Documents received (at least one)')).toBe('+10 points');
    expect(rows.get('Chat tagged with a bank (a sub-tag is set)')).toBe(
      '+5 points'
    );
    expect(rows.get('No customer message for 14 days or more')).toBe(
      '−15 points'
    );
    expect(rows.get('Our last message unanswered for 3 days or more')).toBe(
      '−5 points'
    );
    expect(rows.get('A case submitted to a bank, still open')).toBe(
      'at least 50%'
    );
    expect(rows.get('A case the bank approved')).toBe('at least 90%');
    expect(rows.get('A case the bank declined')).toBe('at most 10%');
    expect(rows.get('A case withdrawn')).toBe('at most 10%');
    expect(rows.get('Customer opted out')).toBe('at most 5%');
    expect(rows.get('Customer marked do-not-contact')).toBe('at most 5%');
  });

  it('has a factor code for every rule', () => {
    expect(FACTOR_CODES).toHaveLength(10);
  });
});

describe('bands', () => {
  it('Low < 30, Medium 30–59, High ≥ 60', () => {
    expect(bandOf(0)).toBe('low');
    expect(bandOf(29)).toBe('low');
    expect(bandOf(30)).toBe('medium');
    expect(bandOf(59)).toBe('medium');
    expect(bandOf(60)).toBe('high');
    expect(bandOf(100)).toBe('high');
  });
});

describe('blend', () => {
  it('keeps the model estimate when nothing is known', () => {
    expect(blend(0.42, NONE, NOW)).toEqual({
      modelPercent: 42,
      taamulPercent: 42,
      band: 'medium',
      factors: [],
    });
  });

  it('adds documents and a chosen bank', () => {
    const r = blend(0.5, { ...NONE, documents: 3, bankChosen: true }, NOW);
    expect(r.taamulPercent).toBe(65);
    expect(r.band).toBe('high');
    expect(r.factors).toEqual([
      { code: 'documents', kind: 'points', value: 10, applied: 10, count: 3 },
      { code: 'bank_chosen', kind: 'points', value: 5, applied: 5 },
    ]);
  });

  it('takes 15 off after 14 quiet days, and says how many', () => {
    const r = blend(0.4, { ...NONE, lastCustomerAt: daysAgo(16) }, NOW);
    expect(r.taamulPercent).toBe(25);
    expect(r.factors).toEqual([
      { code: 'quiet', kind: 'points', value: -15, applied: -15, days: 16 },
    ]);
    expect(
      blend(0.4, { ...NONE, lastCustomerAt: daysAgo(13) }, NOW).factors
    ).toEqual([]);
  });

  it('takes 5 off when our last message waited 3+ days, not on top of quiet', () => {
    const waiting = {
      ...NONE,
      lastCustomerAt: daysAgo(6),
      lastOursAt: daysAgo(4),
    };
    expect(blend(0.4, waiting, NOW).factors).toEqual([
      { code: 'unanswered', kind: 'points', value: -5, applied: -5, days: 4 },
    ]);
    const replied = {
      ...NONE,
      lastCustomerAt: daysAgo(4),
      lastOursAt: daysAgo(6),
    };
    expect(blend(0.4, replied, NOW).factors).toEqual([]);
    const quiet = {
      ...NONE,
      lastCustomerAt: daysAgo(20),
      lastOursAt: daysAgo(15),
    };
    expect(blend(0.4, quiet, NOW).factors.map((f) => f.code)).toEqual([
      'quiet',
    ]);
  });

  it('never goes below 0 or above 100 on points', () => {
    expect(
      blend(0.05, { ...NONE, lastCustomerAt: daysAgo(30) }, NOW).factors[0]
    ).toMatchObject({
      applied: -5,
    });
    expect(blend(0.98, { ...NONE, documents: 1 }, NOW).taamulPercent).toBe(100);
  });

  it('floors: submitted at least 50, approved at least 90', () => {
    const s = blend(0.2, { ...NONE, caseState: 'submitted' }, NOW);
    expect(s.taamulPercent).toBe(50);
    expect(s.factors).toEqual([
      { code: 'case_submitted', kind: 'floor', value: 50, applied: 30 },
    ]);
    const held = blend(0.7, { ...NONE, caseState: 'submitted' }, NOW);
    expect(held.taamulPercent).toBe(70);
    expect(held.factors[0]!.applied).toBe(0);
    expect(
      blend(0.1, { ...NONE, caseState: 'approved' }, NOW).taamulPercent
    ).toBe(90);
  });

  it('caps: declined or withdrawn at most 10, opted out or do-not-contact at most 5', () => {
    expect(
      blend(0.8, { ...NONE, caseState: 'declined' }, NOW).taamulPercent
    ).toBe(10);
    expect(
      blend(0.8, { ...NONE, caseState: 'withdrawn' }, NOW).taamulPercent
    ).toBe(10);
    expect(blend(0.8, { ...NONE, optedOut: true }, NOW).taamulPercent).toBe(5);
    expect(blend(0.8, { ...NONE, doNotContact: true }, NOW).taamulPercent).toBe(
      5
    );
  });

  it('a cap wins over a floor, and points come first', () => {
    const r = blend(
      0.3,
      { ...NONE, documents: 1, caseState: 'approved', optedOut: true },
      NOW
    );
    expect(r.taamulPercent).toBe(5);
    expect(r.factors.map((f) => [f.code, f.applied])).toEqual([
      ['documents', 10],
      ['case_approved', 50],
      ['opted_out', -85],
    ]);
    expect(r.modelPercent).toBe(30);
    expect(r.band).toBe('low');
  });

  it('lists the higher cap first so each shows what it took', () => {
    const r = blend(
      0.8,
      { ...NONE, caseState: 'declined', doNotContact: true },
      NOW
    );
    expect(r.factors).toEqual([
      { code: 'case_declined', kind: 'cap', value: 10, applied: -70 },
      { code: 'do_not_contact', kind: 'cap', value: 5, applied: -5 },
    ]);
  });

  it('treats a bad model number as 0', () => {
    expect(blend(Number.NaN, NONE, NOW).modelPercent).toBe(0);
    expect(blend(7, NONE, NOW).modelPercent).toBe(100);
  });
});

describe('case state', () => {
  const open = (stage: string) => ({
    id: 'k',
    stage,
    outcome: null,
    closed_at: null,
  });
  const shut = (stage: string, outcome: string | null) => ({
    id: 'k',
    stage,
    outcome,
    closed_at: '2026-12-01T00:00:00Z',
  });
  it('picks the furthest case', () => {
    expect(caseStateOf([])).toBeNull();
    expect(caseStateOf([open('Interested')])).toBe('presub');
    expect(caseStateOf([open('Under review')])).toBe('submitted');
    expect(caseStateOf([open('Bank X own stage')])).toBe('submitted');
    expect(caseStateOf([shut('Declined', 'Declined'), open('Submitted')])).toBe(
      'submitted'
    );
    expect(
      caseStateOf([shut('Closed', 'Approved'), shut('Declined', 'Declined')])
    ).toBe('approved');
    expect(caseStateOf([shut('Withdrawn', 'Withdrawn')])).toBe('withdrawn');
    expect(caseStateOf([shut('Closed', null)])).toBeNull();
  });

  it('counts a closed case by its outcome, an open approval as approved (423)', () => {
    // Approved is open since 423, waiting to be funded: the bank approved it.
    expect(caseStateOf([open('Approved')])).toBe('approved');
    expect(caseStateOf([open('Submitted')])).toBe('submitted');
    expect(caseStateOf([shut('Funded', 'Approved')])).toBe('approved');
    // A legacy approval, closed at Approved before 423.
    expect(caseStateOf([shut('Approved', 'Approved')])).toBe('approved');
    expect(caseStateOf([shut('Unfunded', 'Unfunded')])).toBe('declined');
    expect(caseStateOf([shut('Unfunded', 'Unfunded'), open('Approved')])).toBe(
      'approved'
    );
  });
});

describe('transcript', () => {
  it('maps speakers and media to placeholders, never a file name', () => {
    expect(
      messageText(
        msg({ content_type: 'document', content_text: 'Ahmed passport.pdf' })
      )
    ).toBe('[document]');
    expect(messageText(msg({ content_type: 'image', content_text: '' }))).toBe(
      '[photo]'
    );
    expect(
      messageText(msg({ content_type: 'image', content_text: 'my licence' }))
    ).toBe('[photo] my licence');
    expect(
      messageText(msg({ content_type: 'audio', content_text: null }))
    ).toBe('[voice note]');
    expect(
      messageText(msg({ content_type: 'template', content_text: null }))
    ).toBe('[template message]');
    const t = buildTranscript([
      msg({ id: 'a', sender_type: 'customer' }),
      msg({ id: 'b', sender_type: 'agent', content_text: 'hi' }),
      msg({ id: 'c', sender_type: 'bot', content_text: 'auto' }),
    ]);
    expect(t.map((x) => x.speaker)).toEqual([
      'customer',
      'sales_rep',
      'sales_rep',
    ]);
  });

  it('keeps the last 60 turns with text, oldest first', () => {
    const many = Array.from({ length: 80 }, (_, i) =>
      msg({
        id: `m${i}`,
        content_text: i === 79 ? '' : `t${i}`,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      })
    ).reverse();
    const picked = pickTurns(many);
    expect(picked).toHaveLength(60);
    expect(picked[0]!.id).toBe('m19');
    expect(picked.at(-1)!.id).toBe('m78');
  });

  it('redacts identifiers before anything is sent', () => {
    const [turn] = buildTranscript([
      msg({
        content_text:
          'my emirates id is 784-1990-1234567-1 and email ali@example.com, call +971 50 123 4567',
      }),
    ]);
    expect(turn!.message).not.toContain('784-1990-1234567-1');
    expect(turn!.message).not.toContain('ali@example.com');
    expect(turn!.message).not.toContain('123 4567');
    expect(turn!.message).toContain('[EMAIL]');
  });

  it('uses the English translation of an Arabic turn, redacted too', () => {
    const ar = msg({ id: 'ar', content_text: 'أريد قرضاً لشركتي' });
    expect(needsTranslation(ar)).toBe(true);
    expect(needsTranslation(msg({ content_text: 'I want a loan' }))).toBe(
      false
    );
    expect(
      needsTranslation(
        msg({ content_type: 'document', content_text: 'عقد.pdf' })
      )
    ).toBe(false);
    const [t] = buildTranscript(
      [ar],
      new Map([['ar', 'I want a loan for my company, mail me at a@b.co']])
    );
    expect(t!.message).toBe('I want a loan for my company, mail me at [EMAIL]');
    const [caption] = buildTranscript(
      [msg({ id: 'p', content_type: 'image', content_text: 'رخصتي التجارية' })],
      new Map([['p', 'my trade licence']])
    );
    expect(caption!.message).toBe('[photo] my trade licence');
  });

  it('clips a long turn to the sidecar limit', () => {
    const [t] = buildTranscript([msg({ content_text: 'a'.repeat(5000) })]);
    expect(t!.message).toHaveLength(4000);
  });

  it('finds when each side last wrote', () => {
    expect(
      lastMessages([
        msg({ sender_type: 'customer', created_at: daysAgo(5) }),
        msg({ sender_type: 'agent', created_at: daysAgo(2) }),
        msg({ sender_type: 'customer', created_at: daysAgo(3) }),
        msg({ sender_type: 'bot', created_at: daysAgo(4) }),
      ])
    ).toEqual({ lastCustomerAt: daysAgo(3), lastOursAt: daysAgo(2) });
    expect(lastMessages([])).toEqual({
      lastCustomerAt: null,
      lastOursAt: null,
    });
  });
});

describe('what leaves as text, in either language', () => {
  const ARABIC_LOCATION = 'منزلي - شارع الوصل دبي - 25.2048,55.2708';
  const ENGLISH_LOCATION = 'My home - Al Wasl St Dubai - 25.2048,55.2708';

  it('a location or contact card is only its placeholder, Arabic or English', () => {
    for (const text of [ARABIC_LOCATION, ENGLISH_LOCATION]) {
      for (const kind of [
        'location',
        'contacts',
        'document',
        'audio',
      ] as const) {
        const msgOf = msg({ id: 'l', content_type: kind, content_text: text });
        expect(needsTranslation(msgOf)).toBe(false);
        const [t] = buildTranscript([msgOf], new Map([['l', 'TRANSLATED']]));
        expect(t!.message).not.toContain('Wasl');
        expect(t!.message).not.toContain('الوصل');
        expect(t!.message).not.toContain('TRANSLATED');
        expect(t!.message).toMatch(/^\[[a-z ]+\]$/);
      }
    }
  });

  it('translates text, captions, templates and button replies', () => {
    for (const kind of [
      'text',
      'image',
      'video',
      'template',
      'interactive',
    ] as const)
      expect(
        needsTranslation(
          msg({ content_type: kind, content_text: 'أريد قرضا لشركتي' })
        )
      ).toBe(true);
    const [tpl] = buildTranscript(
      [
        msg({
          id: 't',
          content_type: 'template',
          content_text: 'مرحبا بك في تعامل',
        }),
      ],
      new Map([['t', 'Welcome to Taamul']])
    );
    expect(tpl!.message).toBe('Welcome to Taamul');
  });

  it('an Arabic turn with no English is a placeholder, never raw Arabic', () => {
    const [text, caption, button] = buildTranscript([
      msg({ id: 'a', content_text: 'أريد قرضا لشركتي' }),
      msg({ id: 'b', content_type: 'image', content_text: 'رخصتي التجارية' }),
      msg({ id: 'c', content_type: 'interactive', content_text: 'نعم أوافق' }),
    ]);
    expect(text!.message).toBe(ARABIC_PLACEHOLDER);
    expect(caption!.message).toBe('[photo]');
    expect(button!.message).toBe(ARABIC_PLACEHOLDER);
    // English stays as written.
    const [en] = buildTranscript([msg({ content_text: 'I want a loan' })]);
    expect(en!.message).toBe('I want a loan');
  });
});

describe('the transcript total', () => {
  const turn = (n: number, len: number) => ({
    speaker: 'customer' as const,
    message: String(n).padEnd(len, 'x'),
  });

  it('drops the oldest turns first and always keeps the last', () => {
    const turns = Array.from({ length: 10 }, (_, i) => turn(i, 4000));
    const kept = capTranscript(turns);
    expect(kept.reduce((n, t) => n + t.message.length, 0)).toBeLessThanOrEqual(
      CONVERSION_MAX_TOTAL_CHARS
    );
    expect(kept).toHaveLength(6);
    expect(kept[0]!.message.startsWith('4')).toBe(true);
    expect(kept.at(-1)).toBe(turns.at(-1));
    expect(capTranscript([turn(1, 30_000)])).toHaveLength(1);
    expect(capTranscript([turn(1, 10), turn(2, 30_000)])).toHaveLength(1);
    expect(capTranscript([])).toEqual([]);
  });

  it('is applied by buildTranscript', () => {
    const long = Array.from({ length: 60 }, (_, i) =>
      msg({ id: `m${i}`, content_text: 'a'.repeat(1000) })
    );
    expect(buildTranscript(long)).toHaveLength(24);
  });
});
