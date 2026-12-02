import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import type { QueueItem } from '@/lib/desk/store';
import { SortPanel } from './sort-panel';

// First render only (no DOM in the node environment): what a person sees
// before touching anything. The rules themselves are in
// lib/desk/sorting.test.ts.

vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: 'a1' }),
}));

const ITEM: QueueItem = {
  itemId: '11111111-1111-4111-8111-111111111111',
  uploadedBy: 'u1',
  receivedAt: '2026-11-29T10:00:00Z',
  ageSeconds: 30,
  originalName: 'licence.pdf',
  mime: 'application/pdf',
  sizeBytes: 10,
  hasFile: true,
  queueBankCode: null,
  queueReason: 'NO_CASE',
  uploaderName: 'Omar',
  kind: 'pending_doc',
  bankCode: null,
  caseRef: null,
  companyName: null,
  tradeLicence: null,
  product: null,
  contactId: null,
  docKey: null,
  note: null,
};

type Suggestions = React.ComponentProps<typeof SortPanel>['suggestions'];

const html = (suggestions: Suggestions) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <SortPanel
        item={ITEM}
        items={[ITEM]}
        banks={[]}
        suggestions={suggestions}
        onDone={() => undefined}
      />
    </NextIntlClientProvider>
  );

describe('SortPanel first render', () => {
  it('says why the item is here and selects no case', () => {
    const out = html([]);
    expect(out).toContain('Omar did not say which case it is for');
    expect(out).toContain('No case is selected');
    expect(out).not.toContain('checked');
    expect(out).not.toContain('Suggested (none selected)');
  });

  it('keeps File off and says why', () => {
    const out = html([]);
    expect(out).toMatch(/<button[^>]*disabled[^>]*>File/);
    expect(out).toContain('Pick a case first');
  });

  it('lists suggestions with a word badge, none selected', () => {
    const out = html([
      {
        caseId: 'c1',
        label: 'TC-26-04271-RAK',
        band: 'strong',
        reason: 'Same licence number',
      },
    ]);
    expect(out).toContain('Suggested (none selected)');
    expect(out).toContain('STRONG');
    expect(out).toContain('Same licence number');
    expect(out).not.toContain('checked');
  });
});

describe('SortPanel with Jev hints', () => {
  const judge = {
    readsAs: {
      line: 'Trade licence - STRONG',
      text: 'Trade licence',
      band: 'strong' as const,
    },
    kind: { value: 'pending_doc', band: 'strong' as const },
    bank: null,
    docType: {
      docKey: 'trade_licence',
      label: 'Trade licence',
      band: 'strong' as const,
    },
    companyInFile: {
      value: 'KITE GENERAL TRADING LLC',
      band: 'possible' as const,
    },
    cases: { close: false, candidates: [] },
    flags: [
      {
        code: 'company_differs' as const,
        band: 'possible' as const,
        level: null,
      },
    ],
  };
  const render = () =>
    renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={en}>
        <SortPanel
          item={ITEM}
          items={[ITEM]}
          banks={[]}
          suggestions={[
            {
              caseId: 'c1',
              label: 'TC-26-00001-RAK',
              band: 'strong',
              reason: 'by reference',
            },
          ]}
          judge={judge}
          onDone={() => undefined}
        />
      </NextIntlClientProvider>
    );

  it('shows what Jev read as words, and still selects no case', () => {
    const out = render();
    expect(out).toContain('Trade licence');
    expect(out).toContain('KITE GENERAL TRADING LLC');
    expect(out).toContain('may not be this case');
    expect(out).toContain('suggestions only');
    expect(out).toContain('No case is selected');
    expect(out).not.toContain('checked');
  });
});
