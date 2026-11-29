import { describe, expect, it } from 'vitest';

import {
  dubaiDayKey,
  filterCounts,
  groupByDay,
  matchesSearch,
  needsAttention,
  prefillFromItem,
  rowAction,
  uploadsToday,
  visibleItems,
} from './my-uploads';
import type { MyItem } from './store';

const mk = (p: Partial<MyItem>): MyItem => ({
  itemId: Math.random().toString(36),
  receivedAt: '2026-11-29T08:00:00Z',
  state: 'filed',
  caseId: null,
  caseNumber: null,
  originalName: null,
  fileId: null,
  queueBankCode: null,
  queueReason: null,
  rejectReason: null,
  duplicateOfItem: null,
  duplicateOfUploader: null,
  kind: 'pending_doc',
  bankCode: null,
  caseRef: null,
  companyName: null,
  tradeLicence: null,
  product: null,
  contactId: null,
  docKey: null,
  note: null,
  ...p,
});

describe('Dubai days', () => {
  it('uses the Dubai calendar, not UTC', () => {
    // 22:30 UTC on the 28th is 02:30 on the 29th in Dubai (UTC+4).
    expect(dubaiDayKey('2026-11-28T22:30:00Z')).toBe('2026-11-29');
    expect(dubaiDayKey('2026-11-28T19:59:00Z')).toBe('2026-11-28');
    expect(dubaiDayKey('nonsense')).toBeNull();
  });
  it('groups into today, yesterday and dates, newest first', () => {
    const now = new Date('2026-11-29T10:00:00Z');
    const a = mk({ receivedAt: '2026-11-29T09:00:00Z' });
    const b = mk({ receivedAt: '2026-11-28T22:30:00Z' }); // Dubai: the 29th
    const c = mk({ receivedAt: '2026-11-28T10:00:00Z' });
    const d = mk({ receivedAt: '2026-11-20T10:00:00Z' });
    const bad = mk({ receivedAt: 'x' });
    const g = groupByDay([d, c, b, a, bad], now);
    expect(g.map((x) => [x.heading, x.dayKey])).toEqual([
      ['today', '2026-11-29'],
      ['yesterday', '2026-11-28'],
      ['date', '2026-11-20'],
    ]);
    expect(g[0]!.items).toEqual([a, b]);
  });
  it('knows yesterday across a month end', () => {
    const now = new Date('2026-12-01T10:00:00Z');
    const g = groupByDay([mk({ receivedAt: '2026-11-30T10:00:00Z' })], now);
    expect(g[0]!.heading).toBe('yesterday');
  });
  it('counts today with the same clock', () => {
    const now = new Date('2026-11-29T10:00:00Z');
    expect(
      uploadsToday(
        [
          mk({ receivedAt: '2026-11-28T22:30:00Z' }),
          mk({ receivedAt: '2026-11-28T10:00:00Z' }),
        ],
        now
      )
    ).toBe(1);
  });
});

describe('counts and attention', () => {
  it('counts every state', () => {
    expect(
      filterCounts([
        mk({ state: 'filed' }),
        mk({ state: 'filed' }),
        mk({ state: 'rejected' }),
        mk({ state: 'untagged' }),
      ])
    ).toEqual({ all: 4, untagged: 1, rejected: 1, filed: 2, duplicate: 0 });
  });
  it('flags rejected and fixable waiting uploads only', () => {
    expect(needsAttention(mk({ state: 'rejected' }))).toBe(true);
    expect(
      needsAttention(mk({ state: 'untagged', queueReason: 'NO_CASE' }))
    ).toBe(true);
    expect(
      needsAttention(mk({ state: 'untagged', queueReason: 'BANK_MISMATCH' }))
    ).toBe(false);
    expect(needsAttention(mk({ state: 'untagged', queueReason: null }))).toBe(
      false
    );
    expect(needsAttention(mk({ state: 'filed' }))).toBe(false);
  });
});

describe('search', () => {
  const i = mk({
    caseNumber: 'TC-26-00412-RAK',
    originalName: 'Trade_Licence.pdf',
    companyName: 'Al Noor Trading LLC',
  });
  it('finds by case number however it is typed', () => {
    expect(matchesSearch(i, 'tc-26-00412-rak')).toBe(true);
    expect(matchesSearch(i, 'tc2600412')).toBe(true);
    expect(matchesSearch(i, '00412')).toBe(true);
  });
  it('finds by file name and company, all words required', () => {
    expect(matchesSearch(i, 'licence')).toBe(true);
    expect(matchesSearch(i, 'noor trading')).toBe(true);
    expect(matchesSearch(i, 'noor passport')).toBe(false);
  });
  it('empty search matches everything; a miss matches nothing', () => {
    expect(matchesSearch(i, '   ')).toBe(true);
    expect(matchesSearch(i, 'zzz')).toBe(false);
    expect(matchesSearch(mk({}), 'abc')).toBe(false);
  });
  it('combines with the filter', () => {
    const r = mk({ state: 'rejected', originalName: 'a.pdf' });
    expect(visibleItems([i, r], 'rejected', '')).toEqual([r]);
    expect(visibleItems([i, r], 'all', 'a.pdf')).toEqual([r]);
  });
});

describe('row action', () => {
  it('one action per row', () => {
    expect(rowAction({ state: 'untagged' })).toBe('addTag');
    expect(rowAction({ state: 'rejected' })).toBe('uploadNew');
    expect(rowAction({ state: 'filed' })).toBeNull();
    expect(rowAction({ state: 'duplicate' })).toBeNull();
  });
  it('prefills the case of a rejected upload', () => {
    expect(
      prefillFromItem(
        mk({
          kind: 'pending_doc',
          caseNumber: 'TC-26-00412-RAK',
          bankCode: 'b',
        })
      )
    ).toEqual({
      kind: 'pending_doc',
      bankCode: 'b',
      caseRef: 'TC-26-00412-RAK',
    });
    expect(
      prefillFromItem(mk({ kind: 'info', caseRef: ' 4302 rak5 ' }))?.caseRef
    ).toBe('4302RAK5');
    expect(
      prefillFromItem(
        mk({ kind: 'new_case', companyName: 'A', tradeLicence: '1' })
      )
    ).toMatchObject({ kind: 'new_case', companyName: 'A', tradeLicence: '1' });
    expect(prefillFromItem(mk({ kind: null }))).toBeNull();
  });
});
