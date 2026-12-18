import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  caseNotFunded,
  caseStatusView,
  contactPersonLine,
  STAGE_CHIP,
  STAGE_CHIP_OTHER,
  stageChipClass,
  activeFilterCount,
  moreFiltersCount,
  appendRows,
  DEFAULT_STAGES,
  effectiveSnoozed,
  EMPTY_FILTERS,
  filtersFromSearch,
  filtersToSearch,
  formatAed,
  stageFilterOptions,
  inboxUrl,
  isPresubStage,
  parseBanks,
  parseDays,
  parseInboxPage,
  PRESUB_STAGES,
  type InboxFilters,
} from './ui';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/130_case_leads.sql'),
  'utf8'
);
const SQL_423 = readFileSync(
  join(process.cwd(), 'supabase/migrations/423_case_funded_unfunded.sql'),
  'utf8'
);

describe('DEFAULT_STAGES', () => {
  it("equals 423's case_default_stages(), in order", () => {
    const fn =
      /FUNCTION public\.case_default_stages\(\)[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/.exec(
        SQL_423
      );
    expect(fn, 'case_default_stages() not found in 423').not.toBeNull();
    const stages = [...fn![1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
    expect(stages.length).toBeGreaterThan(0);
    expect(DEFAULT_STAGES).toEqual(stages);
  });

  it("starts with 130's case_presub_stages(), which isPresubStage matches", () => {
    const fn =
      /FUNCTION public\.case_presub_stages\(\)[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/.exec(
        SQL
      );
    expect(fn, 'case_presub_stages() not found in 130').not.toBeNull();
    const presub = [...fn![1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
    expect(PRESUB_STAGES).toEqual(presub);
    expect(DEFAULT_STAGES.slice(0, presub.length)).toEqual(presub);
    expect(DEFAULT_STAGES.filter(isPresubStage)).toEqual(presub);
    expect(isPresubStage('Submitted')).toBe(false);
    expect(isPresubStage(null)).toBe(false);
  });
});

const search = (q: string) => {
  const p = new URLSearchParams(q);
  return (k: string) => p.get(k);
};

const ALL: InboxFilters = {
  q: 'tc-26',
  bank: 'ADCB',
  stage: 'Under review',
  agent: 'u1',
  priority: 'urgent',
  slaState: 'overdue',
  customerWaiting: true,
  documentsMissing: true,
  bankQueryOpen: true,
  includeClosed: true,
  noActivityDays: 5,
  snoozed: 'only',
  mentionedMe: true,
  sort: 'stalest',
};

describe('filters <-> URL', () => {
  it('reads nothing as the defaults and writes the defaults as nothing', () => {
    expect(filtersFromSearch(search(''))).toEqual(EMPTY_FILTERS);
    expect(filtersToSearch(EMPTY_FILTERS)).toBe('');
    expect(activeFilterCount(EMPTY_FILTERS)).toBe(0);
  });

  it('round-trips every filter', () => {
    const qs = filtersToSearch(ALL);
    expect(qs).toBe(
      'q=tc-26&bank=ADCB&stage=Under+review&agent=u1&priority=urgent&sla_state=overdue' +
        '&customer_waiting=true&documents_missing=true&bank_query_open=true' +
        '&include_closed=true&no_activity_days=5&snoozed=only&mentionedMe=true' +
        '&sort=stalest'
    );
    expect(filtersFromSearch(search(qs))).toEqual(ALL);
    // The sort orders, it does not narrow.
    expect(activeFilterCount(ALL)).toBe(13);
  });

  it('drops unknown values instead of sending them', () => {
    expect(
      filtersFromSearch(
        search(
          'priority=asap&sla_state=late&sort=random&customer_waiting=yes' +
            '&no_activity_days=0&bank=%20%20&snoozed=maybe&mentionedMe=1'
        )
      )
    ).toEqual(EMPTY_FILTERS);
  });

  it('leaves the new defaults out and writes each non-default by name', () => {
    expect(filtersToSearch({ ...EMPTY_FILTERS, snoozed: 'hide' })).toBe('');
    expect(filtersToSearch({ ...EMPTY_FILTERS, mentionedMe: false })).toBe('');
    expect(filtersToSearch({ ...EMPTY_FILTERS, snoozed: 'all' })).toBe(
      'snoozed=all'
    );
    expect(filtersToSearch({ ...EMPTY_FILTERS, mentionedMe: true })).toBe(
      'mentionedMe=true'
    );
    expect(activeFilterCount({ ...EMPTY_FILTERS, snoozed: 'only' })).toBe(1);
    expect(activeFilterCount({ ...EMPTY_FILTERS, mentionedMe: true })).toBe(1);
    expect(filtersFromSearch(search('snoozed=all')).snoozed).toBe('all');
    expect(filtersFromSearch(search('mentionedMe=true')).mentionedMe).toBe(
      true
    );
  });

  it('accepts 1..3650 whole days only', () => {
    expect(parseDays('1')).toBe(1);
    expect(parseDays(' 3650 ')).toBe(3650);
    expect(parseDays('3651')).toBeNull();
    expect(parseDays('0')).toBeNull();
    expect(parseDays('2.5')).toBeNull();
    expect(parseDays('-3')).toBeNull();
    expect(parseDays(null)).toBeNull();
  });
});

describe('inboxUrl', () => {
  it('sends only chosen filters, the page size and the cursor', () => {
    expect(inboxUrl(EMPTY_FILTERS, null)).toBe('/api/cases?limit=50');
    expect(
      inboxUrl({ ...EMPTY_FILTERS, customerWaiting: true }, 'cur 1', 20)
    ).toBe('/api/cases?customer_waiting=true&limit=20&after=cur+1');
    expect(
      inboxUrl({ ...EMPTY_FILTERS, snoozed: 'only', mentionedMe: true }, null)
    ).toBe('/api/cases?snoozed=only&mentionedMe=true&limit=50');
  });
});

const row = {
  caseId: 'c1',
  bankCode: 'ADCB',
  bankName: 'ADCB',
  stage: 'Submitted',
  agentId: 'u1',
  coordinatorId: null,
  priority: 'high',
  dueAt: '2026-10-20T08:00:00.000Z',
  slaState: 'due_soon',
  overdueRank: [0, 1],
  customerWaiting: true,
  documentsMissing: 2,
  bankQueryOpen: false,
  lastActivityAt: '2026-10-19T08:00:00.000Z',
  lastTouchedBy: 'u2',
  openTaskOverdueCount: 1,
  submissionRef: 'SUB-1',
  submissionStatus: 'BANK_QUERY',
  isLead: false,
  contactId: 'k1',
  contactName: 'Sara',
  contactOwnName: 'Sara K',
  product: 'Home loan',
  amount: 1250000.5,
  openedAt: '2026-10-01T00:00:00.000Z',
  closedAt: null,
  cursor: 'x',
};

describe('parseInboxPage', () => {
  it('reads rows and the cursor', () => {
    const page = parseInboxPage({ rows: [row], nextCursor: 'n1' });
    expect(page.nextCursor).toBe('n1');
    expect(page.rows).toEqual([
      {
        caseId: 'c1',
        caseNumber: null,
        refNumber: null,
        bankCode: 'ADCB',
        bankName: 'ADCB',
        stage: 'Submitted',
        submissionStatus: 'BANK_QUERY',
        agentId: 'u1',
        coordinatorId: null,
        priority: 'high',
        dueAt: '2026-10-20T08:00:00.000Z',
        slaState: 'due_soon',
        customerWaiting: true,
        documentsMissing: 2,
        bankQueryOpen: false,
        lastActivityAt: '2026-10-19T08:00:00.000Z',
        lastTouchedBy: 'u2',
        openTaskOverdueCount: 1,
        submissionRef: 'SUB-1',
        isLead: false,
        contactId: 'k1',
        contactName: 'Sara',
        contactOwnName: 'Sara K',
        product: 'Home loan',
        amount: 1250000.5,
        openedAt: '2026-10-01T00:00:00.000Z',
        closedAt: null,
        snoozedUntil: null,
        snoozeExpired: false,
      },
    ]);
  });

  it('survives a malformed body and malformed fields', () => {
    expect(parseInboxPage(null)).toEqual({ rows: [], nextCursor: null });
    expect(parseInboxPage({ rows: 'x', nextCursor: '' })).toEqual({
      rows: [],
      nextCursor: null,
    });
    const [r] = parseInboxPage({
      rows: [
        {
          caseId: 'c2',
          priority: 'asap',
          slaState: 'late',
          amount: '12.5',
          documentsMissing: -1,
        },
        { nope: 1 },
        null,
      ],
    }).rows;
    expect(r).toMatchObject({
      caseId: 'c2',
      stage: '',
      priority: 'normal',
      slaState: null,
      amount: 12.5,
      documentsMissing: 0,
      customerWaiting: false,
    });
  });

  it('reads the snooze fields, tolerating their absence', () => {
    const [a, b] = parseInboxPage({
      rows: [
        {
          caseId: 'c1',
          snoozedUntil: '2026-10-20T05:00:00.000Z',
          snoozeExpired: true,
        },
        { caseId: 'c2', snoozeExpired: 'yes' },
      ],
    }).rows;
    expect(a.snoozedUntil).toBe('2026-10-20T05:00:00.000Z');
    expect(a.snoozeExpired).toBe(true);
    expect(b.snoozedUntil).toBeNull();
    expect(b.snoozeExpired).toBe(false);
  });

  it('reads isLead only when it is literally true', () => {
    const rows = parseInboxPage({
      rows: [
        { ...row, caseId: 'l1', isLead: true, submissionRef: null },
        { ...row, caseId: 'l2', isLead: 'true' },
        { ...row, caseId: 'l3', isLead: undefined },
      ],
    }).rows;
    expect(rows.map((r) => [r.caseId, r.isLead])).toEqual([
      ['l1', true],
      ['l2', false],
      ['l3', false],
    ]);
  });

  it('keeps one row per case across pages', () => {
    const a = parseInboxPage({ rows: [row] }).rows;
    const b = parseInboxPage({ rows: [row, { ...row, caseId: 'c9' }] }).rows;
    expect(appendRows(a, b).map((r) => r.caseId)).toEqual(['c1', 'c9']);
  });
});

describe('parseBanks / formatAed', () => {
  it('reads the bank list and falls back to empty', () => {
    expect(
      parseBanks({
        banks: [
          { code: 'ADCB', name: 'ADCB', hasOwnStages: false },
          { code: 'FAB' },
          { name: 'no code' },
        ],
      })
    ).toEqual([
      { code: 'ADCB', name: 'ADCB' },
      { code: 'FAB', name: 'FAB' },
    ]);
    expect(parseBanks({ error: 'Forbidden' })).toEqual([]);
    expect(parseBanks(null)).toEqual([]);
  });

  it('formats AED with 2 decimals', () => {
    // Intl separates the code with a no-break space.
    const plain = (s: string | null) => s?.replace(/\s/g, ' ');
    expect(plain(formatAed(1250000.5, 'en'))).toBe('AED 1,250,000.50');
    expect(plain(formatAed(0, 'en'))).toBe('AED 0.00');
    expect(formatAed(null, 'en')).toBeNull();
  });

  it('keeps every digit of a decimal string', () => {
    const plain = (s: string | null) => s?.replace(/\s/g, ' ');
    expect(plain(formatAed('12345678901234567.89', 'en'))).toBe(
      'AED 12,345,678,901,234,567.89'
    );
    expect(plain(formatAed('1200.5', 'en'))).toBe('AED 1,200.50');
    expect(formatAed('abc', 'en')).toBeNull();
  });
});

describe('stageFilterOptions', () => {
  it('lists defaults first, then sorted extras from rows and the selection', () => {
    const rows = [
      { stage: 'Zeta' },
      { stage: DEFAULT_STAGES[0] },
      { stage: 'Alpha' },
      { stage: 'Zeta' },
    ];
    expect(stageFilterOptions(rows, 'Mid')).toEqual([
      ...DEFAULT_STAGES,
      'Alpha',
      'Mid',
      'Zeta',
    ]);
    expect(stageFilterOptions([], null)).toEqual([...DEFAULT_STAGES]);
  });
});

describe('stage chip colours', () => {
  it('colours every default stage, and an unknown one neutrally', () => {
    for (const stage of DEFAULT_STAGES)
      expect(stageChipClass(stage), stage).not.toBe(STAGE_CHIP_OTHER);
    expect(stageChipClass('Sent to credit')).toBe(STAGE_CHIP_OTHER);
    expect(stageChipClass(null)).toBe(STAGE_CHIP_OTHER);
    expect(stageChipClass('constructor')).toBe(STAGE_CHIP_OTHER);
  });

  it('tells the outcomes and the waiting stages apart', () => {
    const outcomes = ['Approved', 'Declined', 'Documents requested'].map(
      stageChipClass
    );
    expect(new Set(outcomes).size).toBe(3);
    expect(stageChipClass('Approved')).toContain('text-success');
    expect(stageChipClass('Declined')).toContain('text-destructive');
  });

  it('pairs every raw hue with a dark-mode shade', () => {
    for (const [stage, cls] of Object.entries(STAGE_CHIP)) {
      const raw = cls.match(/(?<!:)\btext-[a-z]+-\d{3}\b/g) ?? [];
      for (const r of raw)
        expect(cls, `${stage}: ${r}`).toMatch(/\bdark:text-[a-z]+-\d{3}\b/);
      // a light-mode text shade must be dark enough to read on white
      for (const r of raw)
        expect(
          Number(r.split('-').pop()),
          `${stage}: ${r}`
        ).toBeGreaterThanOrEqual(700);
    }
  });
});

describe('caseStatusView', () => {
  it("shows the tracker's status word for word, never a stage name", () => {
    expect(
      caseStatusView({ stage: 'Submitted', submissionStatus: 'BANK_QUERY' })
    ).toEqual({ text: 'BANK_QUERY', chipClass: stageChipClass('Submitted') });
    expect(
      caseStatusView({
        stage: 'Under review',
        submissionStatus: 'UNDER_REVIEW',
      }).text
    ).toBe('UNDER_REVIEW');
  });

  it('shows the stage through showStage, but never the tracker status', () => {
    const show = (stage: string) => `<${stage}>`;
    expect(
      caseStatusView({ stage: 'Submitted', submissionStatus: null }, show)
    ).toEqual({ text: '<Submitted>', chipClass: stageChipClass('Submitted') });
    expect(
      caseStatusView({ stage: 'Submitted', submissionStatus: 'Approved' }, show)
        .text
    ).toBe('Approved');
  });

  it("colours each of Compass's own status names by its meaning", () => {
    const colour = (submissionStatus: string, stage = 'Submitted') =>
      caseStatusView({ stage, submissionStatus }).chipClass;
    expect(colour('To Submit')).toContain('bg-sky-100');
    expect(colour('Inhouse Review')).toContain('bg-indigo-100');
    expect(colour('Submitted')).toBe(stageChipClass('Submitted'));
    expect(colour('Bank Review')).toBe(stageChipClass('Under review'));
    expect(colour('Awaiting Customer Response')).toBe(
      stageChipClass('Documents requested')
    );
    expect(colour('Returned to RO')).toContain('bg-orange-100');
    expect(colour('Awaiting Fulfillment')).toContain('bg-teal-100');
    expect(colour('  awaiting   customer_response ')).toBe(
      colour('Awaiting Customer Response')
    );
    expect(colour('APPROVED')).toBe(stageChipClass('Approved'));
    expect(colour('DECLINED')).toBe(stageChipClass('Declined'));
    // 166: Compass's two withdrawn labels are finished, grey as WITHDRAWN.
    expect(colour('Customer Withdrawn')).toBe(colour('WITHDRAWN'));
    expect(colour('Agency_Withdrawn')).toBe(colour('WITHDRAWN'));
    // 456: Compass's words of 2026-12-18, coloured by what they mean.
    expect(colour('Approved UF')).toBe(stageChipClass('Approved'));
    expect(colour('Approved F', 'Funded')).toBe(stageChipClass('Funded'));
    expect(colour('Rejected')).toBe(stageChipClass('Declined'));
    expect(colour('Cancelled')).toBe(colour('WITHDRAWN'));
    expect(colour('Canceled')).toBe(colour('WITHDRAWN'));
    expect(colour('Agency Withdrawal')).toBe(colour('WITHDRAWN'));
  });

  it('else takes the colour of the stage the status names', () => {
    expect(
      caseStatusView({
        stage: 'Submitted',
        submissionStatus: 'QUERY_ANSWERED',
      }).chipClass
    ).toBe(stageChipClass('Query answered'));
  });

  it("else takes the case's stage colour, never left grey", () => {
    const view = caseStatusView({
      stage: 'Under review',
      submissionStatus: 'Sent to credit',
    });
    expect(view).toEqual({
      text: 'Sent to credit',
      chipClass: stageChipClass('Under review'),
    });
    expect(view.chipClass).not.toBe(STAGE_CHIP_OTHER);
    expect(
      caseStatusView({ stage: 'Submitted', submissionStatus: 'constructor' })
        .chipClass
    ).toBe(stageChipClass('Submitted'));
  });

  it('falls back to the CRM stage for a lead or before any status', () => {
    for (const submissionStatus of [null, '', '  '])
      expect(caseStatusView({ stage: 'Interested', submissionStatus })).toEqual(
        {
          text: 'Interested',
          chipClass: stageChipClass('Interested'),
        }
      );
  });
});

describe('contactPersonLine', () => {
  it("shows the contact's own name when it differs from the customer", () => {
    expect(contactPersonLine('GREEN COMB GENTS SALON L.L.C', 'Omar')).toBe(
      'Omar'
    );
    expect(contactPersonLine(null, ' Omar ')).toBe('Omar');
  });

  it('shows nothing when it adds nothing', () => {
    expect(contactPersonLine('Acme  LLC', 'acme llc')).toBeNull();
    expect(contactPersonLine('Acme LLC', '  ')).toBeNull();
    expect(contactPersonLine('Acme LLC', null)).toBeNull();
  });
});

describe('moreFiltersCount', () => {
  it('counts only the toggles behind More filters', () => {
    expect(moreFiltersCount(EMPTY_FILTERS)).toBe(0);
    expect(moreFiltersCount({ ...EMPTY_FILTERS, bank: 'ADCB', q: 'x' })).toBe(
      0
    );
    expect(moreFiltersCount(ALL)).toBe(7);
    expect(
      moreFiltersCount({ ...EMPTY_FILTERS, snoozed: 'all', noActivityDays: 3 })
    ).toBe(2);
  });
});

describe('snoozed cases while searching', () => {
  const q = { ...EMPTY_FILTERS, q: 'acme' };
  it('shows them when no mode was chosen, and counts no filter for it', () => {
    expect(effectiveSnoozed(q)).toBe('all');
    expect(effectiveSnoozed(EMPTY_FILTERS)).toBe('hide');
    expect(filtersToSearch(q)).toBe('q=acme');
    expect(activeFilterCount(q)).toBe(1);
    expect(moreFiltersCount(q)).toBe(0);
    expect(activeFilterCount({ ...q, snoozed: 'all' })).toBe(1);
    expect(moreFiltersCount({ ...q, snoozed: 'all' })).toBe(0);
  });
  it('a chosen Hide is sent, counted and read back from the URL', () => {
    const hide = { ...q, snoozed: 'hide' as const };
    expect(filtersToSearch(hide)).toBe('q=acme&snoozed=hide');
    expect(filtersFromSearch(search('q=acme&snoozed=hide'))).toEqual(hide);
    expect(activeFilterCount(hide)).toBe(2);
    expect(moreFiltersCount(hide)).toBe(1);
  });
});

describe('caseNotFunded', () => {
  it('is an open case at Approved only', () => {
    expect(caseNotFunded({ stage: 'Approved', closedAt: null })).toBe(true);
    expect(
      caseNotFunded({ stage: 'Approved', closedAt: '2026-12-01T10:00:00Z' })
    ).toBe(false);
    expect(caseNotFunded({ stage: 'Submitted', closedAt: null })).toBe(false);
    expect(caseNotFunded({ stage: 'Funded', closedAt: null })).toBe(false);
    expect(caseNotFunded({ stage: 'approved', closedAt: null })).toBe(false);
  });
});
