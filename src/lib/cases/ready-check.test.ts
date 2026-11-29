import { describe, expect, it } from 'vitest';

import type { CaseFileView, CaseFilesData } from '@/lib/case-files/view';

import {
  buildReadyCheck,
  canSignOffCase,
  daysUntil,
  expiryFlag,
  filesSince,
  latestSignOff,
  localToday,
  parseReady,
  parseSignOff,
  signOffBody,
  signOffName,
  SIGN_OFF_PREFIX,
} from './ready-check';

const file = (over: Partial<CaseFileView>): CaseFileView => ({
  id: 'f1',
  customerDocumentId: 'd1',
  docKey: 'passport',
  version: 1,
  status: 'passed',
  classifySeq: 1,
  checks: null,
  pages: 1,
  expiresOn: null,
  renamedName: null,
  registeredAt: '2026-11-01T10:00:00.000Z',
  registeredBy: null,
  source: null,
  originalName: null,
  mime: null,
  sizeBytes: null,
  ...over,
});

const spec = (docKey: string, over = {}) => ({
  docKey,
  position: 1,
  required: true,
  maxMb: null,
  minValidDays: null,
  ...over,
});

const data = (over: Partial<CaseFilesData>): CaseFilesData => ({
  files: [],
  ready: false,
  spec: [],
  ...over,
});

describe('who signs off', () => {
  it('lets the owner, admin, team lead and coordinator, not the agent', () => {
    for (const r of [
      'super_admin',
      'admin',
      'team_lead',
      'coordinator',
    ] as const)
      expect(canSignOffCase(r)).toBe(true);
    expect(canSignOffCase('agent')).toBe(false);
    expect(canSignOffCase(null)).toBe(false);
  });
});

describe('sign-off note', () => {
  it('builds the plain wording', () => {
    expect(signOffBody('Aisha Khan')).toBe(
      'Ready for submission - signed off by Aisha Khan'
    );
  });

  it('keeps a name on one line and falls back when blank', () => {
    expect(signOffName('  A\nB\t C ')).toBe('A B C');
    expect(signOffName('   ')).toBe('a team member');
    expect(signOffName(null)).toBe('a team member');
    expect(signOffName('x'.repeat(500))).toHaveLength(120);
  });

  const note = (over = {}) => ({
    id: 'n1',
    authorId: 'u1',
    systemAuthor: null,
    body: `${SIGN_OFF_PREFIX}Aisha Khan`,
    createdAt: '2026-11-02T08:00:00.000Z',
    ...over,
  });

  it('reads a person note back', () => {
    expect(parseSignOff(note())).toEqual({
      noteId: 'n1',
      name: 'Aisha Khan',
      at: '2026-11-02T08:00:00.000Z',
    });
  });

  it('ignores system notes, other notes and an empty name', () => {
    expect(parseSignOff(note({ authorId: null }))).toBeNull();
    expect(parseSignOff(note({ systemAuthor: 'system:rules' }))).toBeNull();
    expect(parseSignOff(note({ body: 'Called the bank' }))).toBeNull();
    expect(parseSignOff(note({ body: SIGN_OFF_PREFIX }))).toBeNull();
    expect(parseSignOff(note({ createdAt: 'nope' }))).toBeNull();
  });

  it('picks the newest sign-off', () => {
    const got = latestSignOff([
      note({ id: 'a', createdAt: '2026-11-01T00:00:00.000Z' }),
      note({ id: 'b', createdAt: '2026-11-03T00:00:00.000Z' }),
      note({ id: 'c', body: 'other', createdAt: '2026-11-09T00:00:00.000Z' }),
    ]);
    expect(got?.noteId).toBe('b');
    expect(latestSignOff([])).toBeNull();
  });
});

describe('daysUntil', () => {
  it('counts whole days', () => {
    expect(daysUntil('2026-12-10', '2026-11-29')).toBe(11);
    expect(daysUntil('2026-11-28', '2026-11-29')).toBe(-1);
    expect(daysUntil('2026-11-29', '2026-11-29')).toBe(0);
    expect(daysUntil('bad', '2026-11-29')).toBeNaN();
  });
});

describe('buildReadyCheck', () => {
  const today = '2026-11-29';

  it('has no verdict when nothing is required', () => {
    const r = buildReadyCheck(
      data({ spec: [spec('a', { required: false })] }),
      today
    );
    expect(r.verdict).toBe('no_spec');
    expect(r.required).toBe(0);
  });

  it('lists what is missing, being checked and failed', () => {
    const r = buildReadyCheck(
      data({
        spec: [
          spec('passport', { position: 1 }),
          spec('licence', { position: 2 }),
          spec('visa', { position: 3 }),
          spec('photo', { position: 4, required: false }),
        ],
        files: [
          file({ id: 'a', docKey: 'licence', status: 'pending_checks' }),
          file({
            id: 'b',
            docKey: 'visa',
            status: 'failed',
            checks: [{ name: 'size', ok: false, detail: 'too_large' }],
          }),
        ],
      }),
      today
    );
    expect(r.verdict).toBe('not_ready');
    expect(r.required).toBe(3);
    expect(r.passed).toBe(0);
    expect(r.issues.map((i) => [i.docKey, i.kind])).toEqual([
      ['passport', 'missing'],
      ['licence', 'checking'],
      ['visa', 'failed'],
    ]);
    expect(r.issues[2].failures).toHaveLength(1);
  });

  it('is ready when SQL says ready and nothing expires soon', () => {
    const r = buildReadyCheck(
      data({
        ready: true,
        spec: [spec('passport', { minValidDays: 30 })],
        files: [file({ expiresOn: '2027-06-01' })],
      }),
      today
    );
    expect(r).toMatchObject({ verdict: 'ready', passed: 1, issues: [] });
  });

  it('asks for attention on an expired or short-validity document', () => {
    const r = buildReadyCheck(
      data({
        ready: true,
        spec: [
          spec('passport', { position: 1, minValidDays: 90 }),
          spec('licence', { position: 2 }),
        ],
        files: [
          file({ id: 'a', expiresOn: '2026-12-20' }),
          file({ id: 'b', docKey: 'licence', expiresOn: '2026-11-01' }),
        ],
      }),
      today
    );
    expect(r.verdict).toBe('attention');
    expect(r.issues).toMatchObject([
      { docKey: 'passport', kind: 'short_validity', daysLeft: 21 },
      { docKey: 'licence', kind: 'expired', daysLeft: -28 },
    ]);
  });

  it('does not flag an expiry when the spec sets no minimum and it is future', () => {
    const r = buildReadyCheck(
      data({
        ready: true,
        spec: [spec('passport')],
        files: [file({ expiresOn: '2026-11-30' })],
      }),
      today
    );
    expect(r.verdict).toBe('ready');
  });

  it('follows SQL: a failed newer version outranks an older passed one', () => {
    const r = buildReadyCheck(
      data({
        ready: false,
        spec: [spec('passport')],
        files: [
          file({ id: 'old', version: 1 }),
          file({ id: 'new', version: 2, status: 'failed' }),
        ],
      }),
      today
    );
    expect(r.verdict).toBe('not_ready');
    expect(r.issues[0].kind).toBe('failed');
  });
});

describe('filesSince', () => {
  it('counts files registered after the sign-off', () => {
    const files = [
      { registeredAt: '2026-11-01T00:00:00.000Z' },
      { registeredAt: '2026-11-05T00:00:00.000Z' },
      { registeredAt: '' },
    ];
    expect(filesSince(files, '2026-11-02T00:00:00.000Z')).toBe(1);
    expect(filesSince(files, 'bad')).toBe(0);
  });
});

describe('localToday', () => {
  it('formats a local date', () => {
    expect(localToday(new Date(2026, 10, 9))).toBe('2026-11-09');
  });
});

describe('parseReady', () => {
  it('reads the route answer', () => {
    const r = parseReady({
      files: [],
      ready: true,
      spec: [],
      signOff: { noteId: 'n', name: 'Aisha', at: '2026-11-02T08:00:00.000Z' },
      canSignOff: true,
    });
    expect(r?.signOff?.name).toBe('Aisha');
    expect(r?.canSignOff).toBe(true);
    expect(r?.files.ready).toBe(true);
  });

  it('tolerates no sign-off and rejects junk', () => {
    expect(
      parseReady({ files: [], ready: false, spec: [] })?.signOff
    ).toBeNull();
    expect(parseReady(null)).toBeNull();
    expect(parseReady({ nope: 1 })).toBeNull();
  });
});

describe('expiryFlag', () => {
  const today = '2026-11-29';
  it('flags an expired date', () => {
    expect(expiryFlag('2026-11-20', null, today)).toEqual({
      kind: 'expired',
      days: 9,
    });
  });
  it('flags fewer days left than the spec asks for', () => {
    expect(expiryFlag('2026-12-10', 30, today)).toEqual({
      kind: 'short',
      days: 11,
      min: 30,
    });
  });
  it('is quiet when fine, unknown or the day itself with no minimum', () => {
    expect(expiryFlag('2027-06-01', 30, today)).toBeNull();
    expect(expiryFlag('2026-11-29', null, today)).toBeNull();
    expect(expiryFlag(null, 30, today)).toBeNull();
    expect(expiryFlag('garbage', 30, today)).toBeNull();
  });
});
