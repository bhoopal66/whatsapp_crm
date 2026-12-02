import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import type { JudgeResult } from '@/lib/desk/judge-ui';
import type { TrayItem } from '@/lib/desk/tray';
import { TrayCard } from './tray-tab';

// First render only (no DOM in the node environment): what a sorter sees
// of one tray document with and without Jev's answer (migration 250).
// Advice only: no case is selected and File stays off until one is.

vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: 'a1', user: { id: 'u1' } }),
}));

const RAK = '22222222-2222-4222-8222-222222222222';
const ENB = '33333333-3333-4333-8333-333333333333';

const ITEM: TrayItem = {
  trayId: '11111111-1111-4111-8111-111111111111',
  reason: 'many_cases',
  candidates: [
    {
      caseId: RAK,
      caseNumber: 'TC-26-00001-RAK',
      bankCode: 'RAK',
      company: 'Kite General Trading',
      product: 'Business account',
      why: ['sender'],
    },
    {
      caseId: ENB,
      caseNumber: 'TC-26-00001-ENB',
      bankCode: 'ENBD',
      company: 'Kite General Trading',
      product: 'Business account',
      why: ['sender'],
    },
  ],
  state: 'open',
  receivedAt: '2026-12-01T10:00:00Z',
  ageSeconds: 60,
  escalatedAt: null,
  dutyUserId: null,
  contactId: null,
  contactName: 'Sender',
  contactPhone: null,
  senderCompanies: [],
  documentKind: 'document',
  mime: 'application/pdf',
  originalName: 'licence.pdf',
  caption: null,
  mediaUrl: null,
  resolvedCaseId: null,
  dismissReason: null,
};

const LIVE: JudgeResult = {
  status: 'live',
  suggestions: {
    readsAs: {
      line: 'Trade licence - STRONG',
      text: 'Trade licence',
      band: 'strong',
    },
    kind: null,
    bank: null,
    docType: {
      docKey: 'trade_licence',
      label: 'Trade licence',
      band: 'strong',
    },
    companyInFile: null,
    cases: {
      close: false,
      candidates: [
        {
          caseId: RAK,
          caseNumber: 'TC-26-00001-RAK',
          bankCode: 'RAK',
          band: 'strong',
          reason: 'This case still needs this document',
        },
        {
          caseId: ENB,
          caseNumber: 'TC-26-00001-ENB',
          bankCode: 'ENBD',
          band: null,
          reason: 'x',
        },
      ],
    },
    flags: [{ code: 'incomplete', band: 'possible', level: null }],
  },
};

const html = (judge: JudgeResult) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <TrayCard item={ITEM} onDone={async () => undefined} judge={judge} />
    </NextIntlClientProvider>
  );

describe('TrayCard with Jev', () => {
  it('without an answer: no suggestion words, nothing selected', () => {
    const out = html({ status: 'none' });
    expect(out).not.toContain('Suggested (none selected)');
    expect(out).not.toContain('Suggested by Jev');
    expect(out).not.toContain('checked=""');
  });

  it('live: reads-as, flags and badges, still nothing selected', () => {
    const out = html(LIVE);
    expect(out).toContain('Suggested by Jev');
    expect(out).toContain('Trade licence');
    expect(out).toContain('The document may be incomplete.');
    expect(out).toContain('Suggested (none selected)');
    expect(out).toContain('STRONG');
    expect(out).toContain('This case still needs this document');
    // one badge only: the unbanded case gets none
    expect(out.match(/STRONG|POSSIBLE/g)).toHaveLength(1);
    // no radio is checked and no "Use" button is offered on the tray
    expect(out).not.toContain('checked=""');
    expect(out).not.toContain('Use: Trade licence');
    // File stays off until a person picks a case
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>File/);
  });
});
