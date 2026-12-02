import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { captionCodeOf } from './case-number';
import { QUEUE_REASON_KEYS } from './intake-form';
import {
  BATCH_WINDOW_MS,
  REJECT_CHIPS,
  SORTING_REASON_CODES,
  askUploaderTask,
  batchGroup,
  batchKind,
  bankFilterCounts,
  buildRejectReason,
  companyMismatch,
  docTypeChips,
  filterByBank,
  moveFocus,
  refocus,
  sortingFileBlock,
  sortingKeyAction,
  sortingReasonKey,
  suggestionToCandidate,
  typedCaseNumberMatches,
} from './sorting';
import { rejectBlock } from './form-hints';
import type { QueueItem } from './store';

const NUMBER = 'TC-26-04271-RAK';

function item(over: Partial<QueueItem> = {}): QueueItem {
  return {
    itemId: 'i1',
    uploadedBy: 'u1',
    receivedAt: '2026-11-29T10:00:00Z',
    ageSeconds: 10,
    originalName: 'a.pdf',
    mime: 'application/pdf',
    sizeBytes: 10,
    hasFile: true,
    queueBankCode: null,
    queueReason: null,
    uploaderName: null,
    kind: 'pending_doc',
    bankCode: null,
    caseRef: NUMBER,
    companyName: null,
    tradeLicence: null,
    product: null,
    contactId: null,
    docKey: null,
    note: null,
    ...over,
  };
}

describe('sortingReasonKey', () => {
  const migration = readFileSync(
    join(process.cwd(), 'supabase/migrations/220_case_desk.sql'),
    'utf8'
  );

  it('has a sentence for every reason code migration 220 writes', () => {
    const written = [...migration.matchAll(/v_reason := '([A-Z_]+)'/g)].map(
      (m) => m[1]!
    );
    expect(written.length).toBeGreaterThan(0);
    for (const code of written) {
      if (code === 'CASE_OPEN_FAILED' || code === 'FILE_FAILED') continue;
      expect(SORTING_REASON_CODES as readonly string[]).toContain(code);
    }
    expect([...SORTING_REASON_CODES]).toEqual([...QUEUE_REASON_KEYS]);
  });

  it.each([
    ['NO_KIND', 'pending_doc', 'noKind'],
    ['NO_KIND', null, 'noKind'],
    ['NO_CASE', 'pending_doc', 'noCase'],
    ['NO_CASE', 'info', 'noCase'],
    ['NO_CASE', 'new_case', 'noCompany'],
    ['NO_CONTACT', 'new_case', 'noContact'],
    ['NO_FILE', 'pending_doc', 'noFile'],
    ['CASE_NOT_FOUND', 'info', 'caseNotFound'],
    ['BANK_MISMATCH', 'pending_doc', 'bankMismatch'],
    ['CASE_EXISTS_NAME_MISMATCH', 'new_case', 'nameMismatch'],
  ] as const)('%s for %s is %s', (code, kind, key) => {
    expect(sortingReasonKey(code, kind)).toBe(key);
  });

  it('falls back to a generic line for a refusal hint or no reason', () => {
    expect(sortingReasonKey('CASE_OPEN_FAILED', 'new_case')).toBe('generic');
    expect(sortingReasonKey('FILE_FAILED', 'info')).toBe('generic');
    expect(sortingReasonKey(null, null)).toBe('generic');
    expect(sortingReasonKey('', null)).toBe('generic');
  });
});

describe('sortingKeyAction', () => {
  it('maps J/K and the arrows to next and previous', () => {
    expect(sortingKeyAction({ key: 'j' })).toBe('next');
    expect(sortingKeyAction({ key: 'J' })).toBe('next');
    expect(sortingKeyAction({ key: 'ArrowDown' })).toBe('next');
    expect(sortingKeyAction({ key: 'k' })).toBe('prev');
    expect(sortingKeyAction({ key: 'ArrowUp' })).toBe('prev');
  });
  it('maps Enter to file and R to reject', () => {
    expect(sortingKeyAction({ key: 'Enter' })).toBe('file');
    expect(sortingKeyAction({ key: 'r' })).toBe('reject');
  });
  it('does nothing while typing, on a button, or with a modifier', () => {
    expect(sortingKeyAction({ key: 'j', targetTag: 'INPUT' })).toBeNull();
    expect(sortingKeyAction({ key: 'r', targetTag: 'textarea' })).toBeNull();
    expect(sortingKeyAction({ key: 'j', editable: true })).toBeNull();
    expect(sortingKeyAction({ key: 'Enter', targetTag: 'button' })).toBeNull();
    expect(sortingKeyAction({ key: 'r', ctrlKey: true })).toBeNull();
    expect(sortingKeyAction({ key: 'j', metaKey: true })).toBeNull();
    expect(sortingKeyAction({ key: 'x' })).toBeNull();
  });
});

describe('focus', () => {
  it('moves inside the list and stops at the ends', () => {
    expect(moveFocus(0, -1, 4)).toBe(0);
    expect(moveFocus(1, 1, 4)).toBe(2);
    expect(moveFocus(3, 1, 4)).toBe(3);
    expect(moveFocus(0, 1, 0)).toBe(0);
  });
  it('keeps the focused item after a reload, else its neighbour', () => {
    const a = [{ itemId: 'a' }, { itemId: 'b' }, { itemId: 'c' }];
    expect(refocus(a, a, 'b')).toBe('b');
    expect(refocus(a, [a[0]!, a[2]!], 'b')).toBe('c');
    expect(refocus(a, [a[0]!, a[1]!], 'c')).toBe('b');
    expect(refocus(a, [], 'b')).toBeNull();
  });
});

describe('bank filter', () => {
  const items = [
    item({ itemId: '1', queueBankCode: 'RAK' }),
    item({ itemId: '2', queueBankCode: null }),
    item({ itemId: '3', queueBankCode: 'RAK' }),
  ];
  it('counts and filters, with the no-bank queue as an empty code', () => {
    expect(bankFilterCounts(items).get('RAK')).toBe(2);
    expect(bankFilterCounts(items).get('')).toBe(1);
    expect(filterByBank(items, null)).toHaveLength(3);
    expect(filterByBank(items, 'RAK').map((i) => i.itemId)).toEqual(['1', '3']);
    expect(filterByBank(items, '').map((i) => i.itemId)).toEqual(['2']);
  });
});

describe('docTypeChips', () => {
  it('uses the workspace labels first, then the built-in names', () => {
    expect(
      docTypeChips([{ key: 'trade_licence', label: 'Our licence' }], '')
    ).toEqual([{ value: 'trade_licence', label: 'Our licence' }]);
    expect(docTypeChips([], '').some((c) => c.value === 'passport')).toBe(true);
  });
  it('keeps a value that is not in the list', () => {
    expect(docTypeChips([], 'owner_id_copy')[0]!.value).toBe('owner_id_copy');
  });
});

describe('reject reasons', () => {
  it('has the four quick reasons', () => {
    expect([...REJECT_CHIPS]).toEqual([
      'wrongDocument',
      'notReadable',
      'duplicate',
      'notForBank',
    ]);
  });
  it('joins the chip and the typed words', () => {
    expect(buildRejectReason('Wrong document', '')).toBe('Wrong document');
    expect(buildRejectReason(null, ' too dark ')).toBe('too dark');
    expect(buildRejectReason('Not readable', 'page 2')).toBe(
      'Not readable: page 2'
    );
  });
  it('a reject still needs a reason', () => {
    expect(rejectBlock(buildRejectReason(null, '  '))).toBe('reason');
    expect(rejectBlock(buildRejectReason('Duplicate', ''))).toBeNull();
  });
});

describe('sortingFileBlock (nothing is chosen for the person)', () => {
  const ok = {
    hasCase: true,
    hasKind: true,
    mismatch: false,
    confirmed: false,
  };
  it('is off with no case, whatever else is set', () => {
    expect(sortingFileBlock({ ...ok, hasCase: false })).toBe('noCase');
    expect(sortingFileBlock({ ...ok, hasCase: false, hasKind: false })).toBe(
      'noCase'
    );
  });
  it('is off with no kind', () => {
    expect(sortingFileBlock({ ...ok, hasKind: false })).toBe('noKind');
  });
  it('is off for a pending document that has no file', () => {
    expect(sortingFileBlock({ ...ok, fileMissing: true })).toBe('noFile');
  });
  it('a mismatch needs the confirmation', () => {
    expect(sortingFileBlock({ ...ok, mismatch: true })).toBe('confirm');
    expect(
      sortingFileBlock({ ...ok, mismatch: true, confirmed: true })
    ).toBeNull();
  });
  it('is on with a case and a kind', () => {
    expect(sortingFileBlock(ok)).toBeNull();
  });
});

describe('company mismatch and the typed case number', () => {
  it('compares names the way the SQL does', () => {
    expect(companyMismatch('Acme LLC', 'ACME  llc')).toBe(false);
    expect(companyMismatch('Acme LLC', 'Other LLC')).toBe(true);
    expect(companyMismatch(null, 'Other LLC')).toBe(false);
    expect(companyMismatch('Acme', '')).toBe(false);
  });
  it('is confirmed only by typing the case number', () => {
    expect(typedCaseNumberMatches('tc-26-04271-rak', NUMBER)).toBe(true);
    expect(typedCaseNumberMatches(' TC-26-04271- RAK ', NUMBER)).toBe(true);
    expect(typedCaseNumberMatches('confirm', NUMBER)).toBe(false);
    expect(typedCaseNumberMatches('', NUMBER)).toBe(false);
    expect(typedCaseNumberMatches('TC-26-04271', NUMBER)).toBe(false);
    expect(typedCaseNumberMatches('anything', null)).toBe(false);
  });
});

describe('suggestions hook point', () => {
  it('turns a suggestion into a candidate without selecting anything', () => {
    const c = suggestionToCandidate({
      caseId: 'c1',
      label: NUMBER,
      band: 'strong',
      reason: 'Same licence',
    });
    expect(c.caseId).toBe('c1');
    expect(c.caseNumber).toBe(NUMBER);
    expect(c.company).toBe('');
  });
});

describe('batchGroup', () => {
  const picked = { caseNumber: NUMBER, company: 'Acme LLC' };
  const focused = item({ itemId: 'a' });
  const peer = (over: Partial<QueueItem>) =>
    item({ itemId: 'b', receivedAt: '2026-11-29T10:02:00Z', ...over });

  it('offers the focused item and its same-uploader, same-case peers', () => {
    const group = batchGroup(
      [
        focused,
        peer({}),
        peer({ itemId: 'c', caseRef: captionCodeOf(NUMBER)! }),
      ],
      focused,
      picked
    );
    expect(group.map((i) => i.itemId)).toEqual(['a', 'b', 'c']);
  });
  it('offers nothing without a peer or without a chosen case', () => {
    expect(batchGroup([focused], focused, picked)).toEqual([]);
    expect(batchGroup([focused, peer({})], focused, null)).toEqual([]);
    expect(
      batchGroup([focused, peer({})], focused, {
        caseNumber: null,
        company: '',
      })
    ).toEqual([]);
  });
  it('leaves out another uploader, another case, a new case or a late one', () => {
    const others = [
      peer({ itemId: 'x1', uploadedBy: 'u2' }),
      peer({ itemId: 'x2', caseRef: 'TC-26-00001-RAK' }),
      peer({ itemId: 'x3', caseRef: null }),
      peer({ itemId: 'x4', kind: 'new_case' }),
      peer({
        itemId: 'x5',
        receivedAt: new Date(
          Date.parse(focused.receivedAt) + BATCH_WINDOW_MS + 1000
        ).toISOString(),
      }),
      peer({ itemId: 'x6', kind: 'pending_doc', hasFile: false }),
      peer({ itemId: 'x7', companyName: 'Another Co' }),
    ];
    expect(batchGroup([focused, ...others], focused, picked)).toEqual([]);
  });
  it('files a peer as its own kind, else the chosen one', () => {
    expect(batchKind(item({ kind: 'info' }), 'pending_doc')).toBe('info');
    expect(batchKind(item({ kind: null }), 'info')).toBe('info');
  });
});

describe('askUploaderTask', () => {
  it('builds a bounded title and note', () => {
    const t = askUploaderTask(
      { originalName: 'scan.pdf' },
      '  Which case?  ',
      'Question about your upload'
    );
    expect(t.title).toBe('Question about your upload: scan.pdf');
    expect(t.note).toBe('Which case?');
    expect(
      askUploaderTask({ originalName: 'x'.repeat(400) }, 'n', 'P').title
    ).toHaveLength(300);
  });
});
