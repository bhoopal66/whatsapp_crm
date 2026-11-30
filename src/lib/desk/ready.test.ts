import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  canRequestReview,
  mergeOverview,
  parseBlocker,
  parseReadyCheck,
  READY_BLOCKER_CODES,
  type OverviewExtra,
} from './ready';
import type { OverviewRow } from './store';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/366_desk_ready_overview.sql'),
  'utf8'
);

describe('READY_BLOCKER_CODES', () => {
  // 376 restates the evaluation (the sign-off rule): the live body.
  const SQL376 = readFileSync(
    join(process.cwd(), 'supabase/migrations/376_ready_gate_signoff.sql'),
    'utf8'
  );
  it.each([
    [
      '366',
      SQL.slice(
        SQL.indexOf('FUNCTION public.desk_case_ready_eval'),
        SQL.indexOf('FUNCTION public.desk_case_ready(')
      ),
    ],
    [
      '376',
      SQL376.slice(
        SQL376.indexOf('FUNCTION public.desk_case_ready_eval'),
        SQL376.indexOf('FUNCTION public.desk_case_request_review(')
      ),
    ],
  ])('is every blocker %s can name, and nothing else', (_m, evalFn) => {
    expect(evalFn.length).toBeGreaterThan(100);
    // Document problems are written lower-case and upper()-ed.
    const docs = [...evalFn.matchAll(/THEN '([a-z_]+)'/g)].map((m) =>
      m[1].toUpperCase()
    );
    const whole = [
      ...evalFn.matchAll(/(?:ARRAY\['|v_block \|\| ')([A-Z_]+)'/g),
    ].map((m) => m[1]);
    expect(docs).toEqual(['MISSING', 'NOT_PASSED', 'EXPIRES_TOO_SOON']);
    expect([...new Set([...whole, ...docs])].sort()).toEqual(
      [...READY_BLOCKER_CODES].sort()
    );
  });
});

describe('parseReadyCheck', () => {
  it('reads a ready case', () => {
    const c = parseReadyCheck({
      ready: true,
      blockers: [],
      documents: [],
      sign_off: { status: 'approved', decided_at: '2026-11-29T10:00:00Z' },
    });
    expect(c).toEqual({
      ready: true,
      blockers: [],
      signOff: { status: 'approved', decidedAt: '2026-11-29T10:00:00Z' },
    });
  });

  it('reads blockers, with the document a document blocker is about', () => {
    const c = parseReadyCheck({
      ready: false,
      blockers: [
        'MISSING:moa',
        'EXPIRES_TOO_SOON:trade_licence',
        'NO_SIGN_OFF',
      ],
      sign_off: { status: 'pending' },
    });
    expect(c.ready).toBe(false);
    expect(c.blockers.map((b) => [b.code, b.docKey])).toEqual([
      ['MISSING', 'moa'],
      ['EXPIRES_TOO_SOON', 'trade_licence'],
      ['NO_SIGN_OFF', null],
    ]);
    expect(c.signOff.status).toBe('pending');
  });

  it('unwraps an answer keyed by the function name', () => {
    const c = parseReadyCheck({
      desk_case_ready: { ready: false, blockers: ['NO_SIGN_OFF'] },
    });
    expect(c.blockers[0].code).toBe('NO_SIGN_OFF');
  });

  it('fails closed: unreadable, or ready with a blocker, is not ready', () => {
    expect(parseReadyCheck(null).ready).toBe(false);
    expect(parseReadyCheck('ready').ready).toBe(false);
    expect(parseReadyCheck({ ready: 'true' }).ready).toBe(false);
    expect(
      parseReadyCheck({ ready: true, blockers: ['NO_SIGN_OFF'] }).ready
    ).toBe(false);
  });

  it('keeps a code this build does not know, as UNKNOWN with its text', () => {
    expect(parseBlocker('NEW_RULE:x')).toEqual({
      code: 'UNKNOWN',
      docKey: 'x',
      raw: 'NEW_RULE:x',
    });
    expect(
      parseReadyCheck({ sign_off: { status: 'odd' } }).signOff.status
    ).toBe('none');
  });
});

const row = (bankCode: string | null, alert: OverviewRow['alert']) =>
  ({
    bankCode,
    bankName: bankCode,
    shortCode: bankCode,
    holders: 1,
    toSort: 0,
    oldestAgeSeconds: null,
    alert,
  }) satisfies OverviewRow;

const extra = (
  bankCode: string,
  over: Partial<OverviewExtra> = {}
): OverviewExtra => ({
  bankCode,
  primaryId: 'p',
  primaryName: 'Sana',
  secondId: 's',
  secondName: 'Omar',
  toVerify: 0,
  ready: 0,
  ...over,
});

describe('mergeOverview', () => {
  it('puts 366 columns beside 220 rows, keeping the no-bank row last', () => {
    const m = mergeOverview(
      [row('RAK', 'none'), row(null, 'second')],
      [extra('RAK', { toVerify: 9, ready: 3 })]
    );
    expect(
      m.map((r) => [r.bankCode, r.extra?.ready ?? null, r.status])
    ).toEqual([
      ['RAK', 3, 'none'],
      [null, null, 'second'],
    ]);
  });

  it('reads no_second only where 220 sees nothing worse', () => {
    const m = mergeOverview(
      [row('ENBD', 'none'), row('CBD', 'lead')],
      [
        extra('ENBD', { secondId: null, secondName: null }),
        extra('CBD', { secondId: null, secondName: null }),
      ]
    );
    expect(m.map((r) => r.status)).toEqual(['no_second', 'lead']);
  });

  it('adds a bank 220 leaves out only when it has work, as no coordinator', () => {
    const m = mergeOverview(
      [row('RAK', 'none'), row(null, 'none')],
      [
        extra('RAK'),
        extra('ADCB', { primaryId: null, primaryName: null, ready: 1 }),
        extra('FAB', { primaryId: null, primaryName: null }),
      ]
    );
    expect(m.map((r) => [r.bankCode, r.status])).toEqual([
      ['RAK', 'none'],
      ['ADCB', 'no_coordinator'],
      [null, 'none'],
    ]);
  });

  it('reads an added bank from its roles when one lingers', () => {
    const m = mergeOverview(
      [],
      [extra('ADCB', { secondId: null, secondName: null, toVerify: 2 })]
    );
    expect(m.map((r) => r.status)).toEqual(['no_second']);
  });

  it('shows 220 alone before 366 is applied', () => {
    const m = mergeOverview([row('RAK', 'second')], null);
    expect(m).toEqual([
      { ...row('RAK', 'second'), extra: null, status: 'second' },
    ]);
  });
});

describe('canRequestReview (376)', () => {
  const check = (blockers: string[], status: string, ready = false) =>
    parseReadyCheck({ ready, blockers, sign_off: { status } });

  it('offers a review where the sign-off blocks and none waits', () => {
    expect(canRequestReview(check(['NO_SIGN_OFF'], 'none'))).toBe(true);
    expect(canRequestReview(check(['NO_SIGN_OFF'], 'rejected'))).toBe(true);
    expect(
      canRequestReview(check(['MISSING:moa', 'SIGN_OFF_STALE'], 'stale'))
    ).toBe(true);
  });

  it('does not offer one while a draft waits for a decision', () => {
    expect(canRequestReview(check(['NO_SIGN_OFF'], 'pending'))).toBe(false);
  });

  it('does not offer one when the sign-off is not what blocks', () => {
    expect(canRequestReview(check([], 'approved', true))).toBe(false);
    expect(canRequestReview(check(['MISSING:moa'], 'approved'))).toBe(false);
    expect(canRequestReview(check(['NOT_PASSED:moa'], 'reviewer_off'))).toBe(
      false
    );
  });
});
