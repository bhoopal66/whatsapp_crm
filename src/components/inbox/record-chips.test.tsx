import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

// The chat row's chip and the header's links, rendered as the server
// would (no DOM in this environment).
vi.mock('next-intl', () => ({
  useTranslations: (ns?: string) => (k: string, v?: Record<string, unknown>) =>
    `${ns ? `${ns}.` : ''}${k}${v ? `:${JSON.stringify(v)}` : ''}`,
}));
vi.mock('@/hooks/use-stage-label', () => ({
  useStageLabel: () => (s: string) => `stage(${s})`,
}));

import type { ContactRecords } from '@/lib/inbox/record-chips';
import { RecordLinks, RowRecordChip, hasRecordChip } from './record-chips';

const CASE = {
  id: 'k1',
  number: 'TC-26-04271-RAK',
  bankCode: 'RAK',
  stage: 'Bank review',
  submissionStatus: null,
  openedAt: null,
  next: null,
};
const DEAL = {
  id: 'd1',
  title: 'Business account',
  stageName: 'Qualified',
  createdAt: null,
};
const rec = (over: Partial<ContactRecords> = {}): ContactRecords => ({
  cases: [],
  deals: [],
  ...over,
});
const html = (n: React.ReactElement) =>
  renderToStaticMarkup(n).replaceAll('&quot;', '"');

describe('RowRecordChip', () => {
  it("shows the case's number and bank, and what it needs next", () => {
    const out = html(
      <RowRecordChip
        records={rec({
          cases: [{ ...CASE, next: { kind: 'documents', missing: 2 } }],
          deals: [DEAL],
        })}
      />
    );
    expect(out).toContain('TC-26-04271-RAK · RAK');
    expect(out).toContain('Inbox.records.next.documents:{"count":2}');
    expect(out).toContain('text-warning');
    expect(out).toContain('Inbox.records.more:{"count":1}');
    // Never a link: the row is a button.
    expect(out).not.toContain('<a ');
  });

  it('shows the stage when nothing is pressing, and "New case" without a number', () => {
    const out = html(
      <RowRecordChip records={rec({ cases: [{ ...CASE, number: null }] })} />
    );
    expect(out).toContain('Inbox.records.newCase · RAK');
    expect(out).toContain('stage(Bank review)');
  });

  it("shows Compass's own status in place of the stage, as the case page does", () => {
    const waiting = {
      ...CASE,
      stage: 'Submitted',
      submissionStatus: 'To Submit',
    };
    for (const out of [
      html(<RowRecordChip records={rec({ cases: [waiting] })} />),
      html(<RecordLinks records={rec({ cases: [waiting] })} />),
    ]) {
      expect(out).toContain('>To Submit<');
      expect(out).not.toContain('Submitted');
    }
  });

  it("shows a deal's stage when there is no case, and nothing for none", () => {
    expect(html(<RowRecordChip records={rec({ deals: [DEAL] })} />)).toContain(
      'stage(Qualified)'
    );
    expect(html(<RowRecordChip records={rec()} />)).toBe('');
    expect(html(<RowRecordChip records={null} />)).toBe('');
    expect(hasRecordChip(rec())).toBe(false);
    expect(hasRecordChip(rec({ deals: [DEAL] }))).toBe(true);
  });
});

describe('RecordLinks', () => {
  it('links each case (documents tab when that is the need) and each deal', () => {
    const out = html(
      <RecordLinks
        records={rec({
          cases: [
            { ...CASE, id: 'k2', next: { kind: 'documents', missing: 1 } },
            { ...CASE, next: { kind: 'bank_query' } },
          ],
          deals: [DEAL],
        })}
      />
    );
    expect(out).toContain('href="/cases/k2?tab=documents"');
    expect(out).toContain('href="/cases/k1"');
    expect(out).toContain('Inbox.records.next.bank_query');
    expect(out).toContain('href="/pipelines"');
    expect(out).toContain('Business account · stage(Qualified)');
  });

  it('renders nothing without a case or deal', () => {
    expect(html(<RecordLinks records={rec()} />)).toBe('');
    expect(html(<RecordLinks records={undefined} />)).toBe('');
  });
});
