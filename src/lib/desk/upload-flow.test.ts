import { describe, expect, it } from 'vitest';

import {
  EMPTY_FLOW_DRAFT,
  MAX_FILES,
  MAX_FILE_BYTES,
  acceptFiles,
  allDone,
  chipKeys,
  clampStep,
  describeResult,
  draftFromPrefill,
  initialStep,
  prevStep,
  step2Block,
  step3Block,
  submitLabel,
  tagsForFile,
  targetLabel,
  type FlowDraft,
  type LookupSummary,
} from './upload-flow';
import type { ItemResult } from './store';

const L = (status: LookupSummary['status'], extra = {}): LookupSummary => ({
  status,
  foundBank: null,
  foundCaseNumber: null,
  foundCompany: null,
  ...extra,
});
const found = L('found', {
  foundBank: 'rakbank',
  foundCaseNumber: 'TC-26-00412-RAK',
  foundCompany: 'Al Noor Trading LLC',
});
const row = (id: string, docKey = '') => ({ id, name: `${id}.pdf`, docKey });
const draft = (p: Partial<FlowDraft>): FlowDraft => ({
  ...EMPTY_FLOW_DRAFT,
  ...p,
});
const item = (p: Partial<ItemResult>): ItemResult => ({
  itemId: 'i',
  state: 'filed',
  caseId: 'c',
  caseNumber: 'TC-26-00412-RAK',
  captionCode: null,
  fileId: null,
  duplicateOfItem: null,
  queueBankCode: null,
  queueReason: null,
  replayed: false,
  ...p,
});

describe('step 2 block', () => {
  it('needs a kind first (nothing is pre-selected)', () => {
    expect(step2Block(EMPTY_FLOW_DRAFT, found)).toEqual({ code: 'kind' });
  });
  it('waits for the case lookup on an existing case', () => {
    const d = draft({ kind: 'pending_doc', caseRef: '4302RAK' });
    expect(step2Block(d, L('typing'))?.code).toBe('refTyping');
    expect(step2Block(d, L('idle'))?.code).toBe('refTyping');
    expect(step2Block(d, L('loading'))?.code).toBe('refLooking');
    expect(step2Block(d, L('not_found'))?.code).toBe('refNotFound');
    expect(step2Block(d, L('error'))?.code).toBe('refError');
    expect(step2Block(d, found)).toBeNull();
  });
  it('lets a person who cannot preview cases go on', () => {
    expect(
      step2Block(draft({ kind: 'info', caseRef: 'x' }), L('unavailable'))
    ).toBeNull();
  });
  it('refuses a bank that disagrees with the found case', () => {
    const d = draft({ kind: 'pending_doc', bankCode: 'adcb' });
    expect(step2Block(d, found)?.code).toBe('bankMismatch');
    expect(step2Block({ ...d, bankCode: 'rakbank' }, found)).toBeNull();
    expect(step2Block({ ...d, bankCode: '' }, found)).toBeNull();
  });
  it('lists what a new case still needs, ignoring the lookup', () => {
    const b = step2Block(draft({ kind: 'new_case' }), L('idle'));
    expect(b).toEqual({
      code: 'newCaseMissing',
      fields: ['company', 'licence', 'bank', 'product', 'contact'],
    });
    expect(
      step2Block(
        draft({
          kind: 'new_case',
          companyName: 'A',
          tradeLicence: '1',
          bankCode: 'b',
          product: 'p',
          contactId: 'c',
        }),
        L('idle')
      )
    ).toBeNull();
  });
});

describe('step 3 block', () => {
  it('a pending document needs a file', () => {
    expect(step3Block(draft({ kind: 'pending_doc' }))).toBe('fileNeeded');
    expect(
      step3Block(draft({ kind: 'pending_doc', files: [row('a')] }))
    ).toBeNull();
  });
  it('information needs a file or a note', () => {
    expect(step3Block(draft({ kind: 'info' }))).toBe('infoEmpty');
    expect(step3Block(draft({ kind: 'info', note: ' hi ' }))).toBeNull();
    expect(step3Block(draft({ kind: 'info', files: [row('a')] }))).toBeNull();
  });
  it('a new case needs no file', () => {
    expect(step3Block(draft({ kind: 'new_case' }))).toBeNull();
  });
  it('caps the number of files', () => {
    const files = Array.from({ length: MAX_FILES + 1 }, (_, i) => row(`f${i}`));
    expect(step3Block(draft({ kind: 'pending_doc', files }))).toBe('tooMany');
  });
});

describe('steps', () => {
  it('never goes past what is filled in', () => {
    expect(clampStep(3, EMPTY_FLOW_DRAFT, found)).toBe(1);
    const d = draft({ kind: 'pending_doc' });
    expect(clampStep(2, d, L('idle'))).toBe(2);
    expect(clampStep(3, d, L('idle'))).toBe(2);
    expect(clampStep(3, d, found)).toBe(3);
    expect(clampStep(1, d, found)).toBe(1);
  });
  it('goes back one step at a time', () => {
    expect(prevStep(3)).toBe(2);
    expect(prevStep(2)).toBe(1);
    expect(prevStep(1)).toBe(1);
  });
  it('opens a prefilled rejected upload at the file step', () => {
    expect(initialStep(null)).toBe(1);
    expect(
      initialStep({ kind: 'pending_doc', caseRef: 'TC-26-00412-RAK' })
    ).toBe(3);
    expect(initialStep({ kind: 'pending_doc' })).toBe(2);
    expect(initialStep({ kind: 'new_case', companyName: 'A' })).toBe(2);
  });
  it('copies only the fields of its kind into the draft', () => {
    const d = draftFromPrefill({
      kind: 'pending_doc',
      bankCode: 'rakbank',
      caseRef: 'TC-26-00412-RAK',
      companyName: 'ignored',
    });
    expect(d.caseRef).toBe('TC-26-00412-RAK');
    expect(d.companyName).toBe('');
    expect(draftFromPrefill(null)).toBe(EMPTY_FLOW_DRAFT);
  });
});

describe('submit label', () => {
  it('says what it will do', () => {
    const t = targetLabel(draft({ kind: 'pending_doc' }), found);
    expect(t.target).toBe('TC-26-00412-RAK');
    expect(
      submitLabel(
        draft({ kind: 'pending_doc', files: [row('a'), row('b')] }),
        t.target,
        t.company
      )
    ).toEqual({
      key: 'files',
      values: {
        count: 2,
        target: 'TC-26-00412-RAK',
        company: 'Al Noor Trading LLC',
      },
    });
    expect(
      submitLabel(draft({ kind: 'pending_doc', files: [row('a')] }), 'X', '')
        .key
    ).toBe('file');
    expect(submitLabel(draft({ kind: 'info' }), 'X', '').key).toBe('info');
    expect(
      submitLabel(draft({ kind: 'info', files: [row('a')] }), 'X', '').key
    ).toBe('infoFile');
    expect(submitLabel(draft({ kind: 'new_case' }), '', 'Al Noor').key).toBe(
      'newCase'
    );
    expect(
      submitLabel(
        draft({ kind: 'new_case', files: [row('a'), row('b')] }),
        '',
        'Al Noor'
      ).key
    ).toBe('newCaseFiles');
    expect(submitLabel(EMPTY_FLOW_DRAFT, '', '').key).toBe('choose');
  });
  it('falls back to the typed reference when nothing was found', () => {
    expect(
      targetLabel(
        draft({ kind: 'info', caseRef: ' 4302 rak5 ' }),
        L('unavailable')
      ).target
    ).toBe('4302RAK5');
    expect(
      targetLabel(draft({ kind: 'new_case', companyName: ' Al Noor ' }), found)
    ).toEqual({ target: '', company: 'Al Noor' });
  });
});

describe('files', () => {
  const f = (name: string, size: number, type: string) => ({
    name,
    size,
    type,
  });
  it('refuses wrong types, empty and big files', () => {
    const r = acceptFiles(
      [
        f('a.pdf', 10, 'application/pdf'),
        f('b.docx', 10, 'application/msword'),
        f('c.png', 0, 'image/png'),
        f('d.jpg', MAX_FILE_BYTES + 1, 'image/jpeg'),
        f('e.jpg', MAX_FILE_BYTES, 'image/JPEG'),
      ],
      0
    );
    expect(r.accepted.map((x) => x.name)).toEqual(['a.pdf', 'e.jpg']);
    expect(r.refused).toEqual([
      { name: 'b.docx', reason: 'badType' },
      { name: 'c.png', reason: 'empty' },
      { name: 'd.jpg', reason: 'tooBig' },
    ]);
  });
  it('stops at the file limit counting what is already added', () => {
    const many = Array.from({ length: 3 }, (_, i) =>
      f(`${i}.pdf`, 1, 'application/pdf')
    );
    const r = acceptFiles(many, MAX_FILES - 1);
    expect(r.accepted).toHaveLength(1);
    expect(r.refused.every((x) => x.reason === 'tooMany')).toBe(true);
  });
});

describe('chips', () => {
  it('lists the common types with Other last', () => {
    expect(chipKeys([])).toEqual([
      'trade_licence',
      'moa',
      'ejari',
      'passport',
      'emirates_id',
      'bank_statement',
      'kyc_form',
      'other',
    ]);
  });
  it("puts the workspace's own types first, without repeats", () => {
    const k = chipKeys([
      { key: 'salary_cert' },
      { key: 'passport' },
      { key: 'other' },
      { key: 'salary_cert' },
    ]);
    expect(k.slice(0, 2)).toEqual(['salary_cert', 'passport']);
    expect(k.filter((x) => x === 'passport')).toHaveLength(1);
    expect(k.at(-1)).toBe('other');
    expect(k.filter((x) => x === 'other')).toHaveLength(1);
  });
});

describe('tags per file', () => {
  it('an existing case keeps its reference and the file type', () => {
    const d = draft({
      kind: 'pending_doc',
      caseRef: ' 4302RAK5 ',
      note: ' hi ',
    });
    expect(tagsForFile(d, row('a', 'ejari'), null, 'rakbank')).toMatchObject({
      kind: 'pending_doc',
      caseRef: '4302RAK5',
      bankCode: 'rakbank',
      docKey: 'ejari',
      note: 'hi',
      companyName: null,
    });
  });
  it('sends no document type when none was chosen', () => {
    expect(
      tagsForFile(draft({ kind: 'info' }), row('a'), null, null).docKey
    ).toBeNull();
  });
  it("a chosen bank beats the found case's bank", () => {
    expect(
      tagsForFile(draft({ kind: 'info', bankCode: 'x' }), null, null, 'y')
        .bankCode
    ).toBe('x');
  });
  const nc = draft({
    kind: 'new_case',
    companyName: 'Al Noor',
    tradeLicence: '123',
    bankCode: 'rakbank',
    product: 'Loan',
    contactId: 'c1',
  });
  it('the first file opens the new case', () => {
    expect(tagsForFile(nc, row('a'), null, null)).toMatchObject({
      kind: 'new_case',
      companyName: 'Al Noor',
      contactId: 'c1',
      caseRef: null,
    });
  });
  it('later files join the case once it exists', () => {
    expect(
      tagsForFile(
        nc,
        row('b', 'moa'),
        { state: 'filed', caseNumber: 'TC-26-00412-RAK' },
        null
      )
    ).toMatchObject({
      kind: 'pending_doc',
      caseRef: 'TC-26-00412-RAK',
      docKey: 'moa',
      companyName: null,
    });
  });
  it('later files repeat the new case while the first waits', () => {
    expect(
      tagsForFile(nc, row('b'), { state: 'untagged', caseNumber: null }, null)
        .kind
    ).toBe('new_case');
  });
});

describe('results', () => {
  it('names the outcome', () => {
    expect(describeResult(item({}), false)).toEqual({
      outcome: 'filed',
      reason: null,
      copyText: 'TC-26-00412-RAK',
    });
    expect(describeResult(item({ captionCode: '4302RAK5' }), true)).toEqual({
      outcome: 'newCase',
      reason: null,
      copyText: '4302RAK5',
    });
    expect(describeResult(item({ state: 'duplicate' }), false).outcome).toBe(
      'duplicate'
    );
    expect(
      describeResult(
        item({
          state: 'untagged',
          queueReason: 'BANK_MISMATCH',
          queueBankCode: 'adcb',
        }),
        false
      )
    ).toEqual({ outcome: 'queued', reason: 'BANK_MISMATCH', copyText: null });
    expect(describeResult(item({ state: 'rejected' }), false).outcome).toBe(
      'rejected'
    );
  });
  it('an unknown queue reason reads as OTHER', () => {
    expect(
      describeResult(item({ state: 'untagged', queueReason: 'weird' }), false)
        .reason
    ).toBe('OTHER');
  });
  it('allDone needs every row answered', () => {
    const done = { phase: 'done' as const, item: item({}), wasNewCase: false };
    expect(allDone([])).toBe(false);
    expect(allDone([done, done])).toBe(true);
    expect(allDone([done, { phase: 'error', message: 'x' }])).toBe(false);
    expect(allDone([done, { phase: 'waiting' }])).toBe(false);
  });
});
