import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import { rejectBlock, sortFileBlock } from './form-hints';
import {
  REJECT_QUICK,
  SORT_KINDS,
  caseLabel,
  caseNumberTyped,
  enterStartsSearch,
  focusAfter,
  focusAfterAction,
  pickedCase,
  queuePosition,
  quickRejectText,
  searchOutcome,
  searchSequence,
  sortForm,
  sortedLine,
} from './sort-queue';
import type { TrayCandidate } from './tray';

const c = (caseId: string, caseNumber: string | null): TrayCandidate => ({
  caseId,
  caseNumber,
  bankCode: 'RAK',
  company: 'Kite Trading LLC',
  product: null,
  why: [],
});

describe('kind', () => {
  it('offers three kinds; the file form shows until new case is chosen', () => {
    expect(SORT_KINDS).toEqual(['pending_doc', 'new_case', 'info']);
    expect(sortForm(null)).toBe('file');
    expect(sortForm('pending_doc')).toBe('file');
    expect(sortForm('info')).toBe('file');
    expect(sortForm('new_case')).toBe('new');
  });
});

describe('searchOutcome', () => {
  it('never pre-selects a case, even the only result', () => {
    const one = searchOutcome([c('a', 'TC-26-00001-RAK')]);
    expect(one.results).toHaveLength(1);
    expect(one.pickedId).toBeNull();
    expect(pickedCase(one.results, one.pickedId)).toBeNull();
    expect(searchOutcome([c('a', null), c('b', null)]).pickedId).toBeNull();
  });

  it('returns only a case the sorter chose among the results', () => {
    const rs = [c('a', 'X'), c('b', 'Y')];
    expect(pickedCase(rs, 'b')?.caseId).toBe('b');
    expect(pickedCase(rs, 'gone')).toBeNull();
  });
});

describe('caseNumberTyped', () => {
  it('needs the case number, ignoring case and outer spaces', () => {
    expect(caseNumberTyped('  tc-26-04271-rak ', 'TC-26-04271-RAK')).toBe(true);
    expect(caseNumberTyped('TC-26-04271', 'TC-26-04271-RAK')).toBe(false);
    expect(caseNumberTyped('', '')).toBe(false);
  });

  it('no longer accepts the old fixed word', () => {
    expect(caseNumberTyped('confirm', 'TC-26-04271-RAK')).toBe(false);
  });

  it('confirms with the number shown for a case without one', () => {
    const k = c('0123456789abcdef', null);
    expect(caseLabel(k)).toBe('01234567');
    expect(caseNumberTyped('01234567', caseLabel(k))).toBe(true);
  });
});

describe('File button', () => {
  it('stays disabled until a kind and a case are chosen', () => {
    const base = { found: true, kindChosen: true, mismatch: false };
    expect(
      sortFileBlock({ ...base, kindChosen: false, confirmed: false })
    ).toBe('noKind');
    expect(sortFileBlock({ ...base, found: false, confirmed: false })).toBe(
      'noCase'
    );
    expect(sortFileBlock({ ...base, confirmed: false })).toBeNull();
  });

  it('needs the typed case number on a mismatch', () => {
    const base = { found: true, kindChosen: true, mismatch: true };
    const n = 'TC-26-04271-RAK';
    expect(
      sortFileBlock({ ...base, confirmed: caseNumberTyped('confirm', n) })
    ).toBe('confirm');
    expect(
      sortFileBlock({ ...base, confirmed: caseNumberTyped(n, n) })
    ).toBeNull();
  });
});

describe('reject', () => {
  it('quick reasons fill the reason; Other leaves it required', () => {
    expect(REJECT_QUICK).toHaveLength(5);
    expect(quickRejectText('notReadable', 'Not readable')).toBe('Not readable');
    expect(rejectBlock(quickRejectText('duplicate', 'Duplicate'))).toBeNull();
    expect(rejectBlock(quickRejectText('other', 'Other'))).toBe('reason');
  });
});

describe('strings', () => {
  it('has every key the queue reads', () => {
    const q = en.DeskFriendly.queue as Record<string, unknown>;
    const reject = q.reject as Record<string, string>;
    for (const k of REJECT_QUICK) expect(reject[k]).toBeTruthy();
    const done = q.done as Record<string, string>;
    for (const s of ['filed', 'rejected', 'duplicate', 'untagged'] as const)
      expect(
        done[sortedLine({ state: s, caseNumber: 'X' }).key.split('.')[2]]
      ).toBeTruthy();
    expect(en.DeskForms.why.sort.noKind).toBeTruthy();
    expect(en.Desk.sort.mismatch).toContain('{number}');
    expect(en.Desk.sort).not.toHaveProperty('confirmWord');
  });
});

describe('after an action', () => {
  const list = [{ itemId: 'a' }, { itemId: 'b' }, { itemId: 'c' }];
  it('moves focus to the next item still waiting', () => {
    expect(focusAfter(list, 'a', [{ itemId: 'b' }, { itemId: 'c' }])).toBe('b');
    expect(focusAfter(list, 'c', [{ itemId: 'a' }, { itemId: 'b' }])).toBe('b');
    expect(focusAfter(list, 'b', [{ itemId: 'x' }])).toBe('x');
    expect(focusAfter(list, 'a', [])).toBeNull();
  });

  it('counts the position and says what happened', () => {
    expect(queuePosition(list, 'b')).toEqual({ n: 2, total: 3 });
    expect(queuePosition(list, null)).toBeNull();
    expect(sortedLine({ state: 'filed', caseNumber: 'TC-1' })).toEqual({
      key: 'queue.done.filed',
      values: { number: 'TC-1' },
    });
    expect(sortedLine({ state: 'rejected', caseNumber: null }).key).toBe(
      'queue.done.rejected'
    );
    expect(sortedLine({ state: 'untagged', caseNumber: null }).key).toBe(
      'queue.done.other'
    );
  });
});

describe('focusAfterAction', () => {
  const before = [{ itemId: 'a' }, { itemId: 'b' }, { itemId: 'c' }];
  const after = [{ itemId: 'a' }, { itemId: 'c' }];

  it('moves to the next item when the acted-on item is still in focus', () => {
    expect(focusAfterAction('b', before, 'b', after)).toEqual({
      move: true,
      focusId: 'c',
    });
  });

  it('leaves focus alone when the sorter has moved to another item', () => {
    expect(focusAfterAction('a', before, 'b', after)).toEqual({
      move: false,
    });
  });
});

describe('case search', () => {
  it('Enter starts a search only while none is running', () => {
    expect(enterStartsSearch('Enter', false)).toBe(true);
    expect(enterStartsSearch('Enter', true)).toBe(false);
    expect(enterStartsSearch('a', false)).toBe(false);
  });

  it('drops an older reply that lands after a newer search started', () => {
    const seq = searchSequence();
    const first = seq.start();
    const second = seq.start();
    expect(seq.isLatest(first)).toBe(false);
    expect(seq.isLatest(second)).toBe(true);
  });
});
