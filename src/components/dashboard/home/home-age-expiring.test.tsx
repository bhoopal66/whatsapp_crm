import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

// The Cases card's age bar and an expiring-document row, rendered as the
// server would (no DOM in this environment).
vi.mock('next-intl', () => ({
  useTranslations: () => (k: string, v?: Record<string, unknown>) =>
    v ? `${k}:${JSON.stringify(v)}` : k,
  useLocale: () => 'en',
}));
vi.mock('@/hooks/use-stage-label', () => ({
  useStageLabel: () => (s: string) => s,
}));

import type { InboxRow } from '@/lib/cases/ui';
import { AgeBar } from './cases-card';
import { ExpiringRow } from './expiring-docs-card';

const NOW = new Date('2026-12-16T12:00:00Z');
const ago = (d: number) =>
  new Date(NOW.getTime() - d * 86_400_000).toISOString();
const rows = [1, 5, 20, 40].map(
  (d) => ({ lastActivityAt: ago(d), openedAt: null }) as InboxRow
);

describe('AgeBar', () => {
  it('names each bucket with its count and opens the matching cases', () => {
    const html = renderToStaticMarkup(
      <AgeBar rows={rows} truncated={false} now={NOW} />
    );
    expect(html).toContain('ageRange:{&quot;min&quot;:0,&quot;max&quot;:2}');
    expect(html).toContain('ageOver:{&quot;days&quot;:30}');
    expect(html).toContain('href="/cases?no_activity_days=15"');
    expect(html).toContain('href="/cases"');
    // 1 in 0-2, 1 in 3-7, none in 8-14, 1 in 15-30, 1 over 30.
    expect((html.match(/>1</g) ?? []).length).toBe(4);
  });

  it('explains the bar under it', () => {
    const html = renderToStaticMarkup(
      <AgeBar rows={rows} truncated={false} now={NOW} />
    );
    expect(html).toContain('ageHint');
    expect(html).toContain(
      'class="text-muted-foreground mt-2 text-xs">ageHint'
    );
  });

  it('draws a cut list only from the server counts, else not at all', () => {
    const cut = (ages?: { counts: number[]; truncated: boolean } | null) =>
      renderToStaticMarkup(
        <AgeBar rows={rows} truncated={true} ages={ages} now={NOW} />
      );
    expect(cut()).toBe('');
    expect(cut(null)).toBe('');
    const html = cut({ counts: [9, 0, 0, 0, 0], truncated: false });
    expect(html).toContain('>9<');
    expect(html).toContain('ageHint');
  });

  it('shows nothing without a dated case', () => {
    expect(
      renderToStaticMarkup(
        <AgeBar
          rows={[{ lastActivityAt: null, openedAt: null } as InboxRow]}
          truncated={false}
          now={NOW}
        />
      )
    ).toBe('');
  });
});

describe('ExpiringRow', () => {
  const base = {
    fileId: 'f1',
    caseId: 'k1',
    docKey: 'trade_licence',
    caseNumber: 'TC-26-04271-RAK',
    refNumber: null,
    bankCode: 'RAK',
    contactId: 'c1',
    customer: 'Kite LLC',
  };

  it('opens the case and says how long is left', () => {
    const html = renderToStaticMarkup(
      <ExpiringRow
        row={{ ...base, expiresOn: '2026-12-20' }}
        today="2026-12-16"
      />
    );
    expect(html).toContain('href="/cases/k1"');
    expect(html).toContain('Kite LLC · TC-26-04271-RAK · RAK');
    expect(html).toContain('inDays:{&quot;count&quot;:4}');
    expect(html).toContain('text-warning');
  });

  it('says an expired document expired, in the alarm colour', () => {
    const html = renderToStaticMarkup(
      <ExpiringRow
        row={{ ...base, customer: null, expiresOn: '2026-12-11' }}
        today="2026-12-16"
      />
    );
    expect(html).toContain('expired:{&quot;count&quot;:5}');
    expect(html).toContain('text-destructive');
    expect(html).toContain('noCustomer');
  });
});
