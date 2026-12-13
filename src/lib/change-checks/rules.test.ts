import { describe, expect, it } from 'vitest';

import { FINAL_STAGES } from '@/lib/cases/types';

import {
  CHECKED_STAGES,
  dubaiDate,
  EVIDENCE_LIST_MAX,
  fileExpiredPassed,
  fileWrongContact,
  finalOpenTasks,
  stageDocsMissing,
  type CaseContactRow,
  type CaseDocumentRow,
  type CaseFileRow,
  type CaseTaskRow,
  type CustomerDocumentRow,
  type StageChangeRow,
} from './rules';

const ACC = 'acc-1';
const OTHER_ACC = 'acc-2';
const CASE = 'case-1';
const MOVED_AT = '2026-12-10T10:00:00Z';
const BEFORE = '2026-12-10T09:00:00Z';
const AFTER = '2026-12-10T11:00:00Z';

const change = (over: Partial<StageChangeRow> = {}): StageChangeRow => ({
  id: 41,
  account_id: ACC,
  case_id: CASE,
  to_stage: 'Approved',
  actor_id: 'agent-1',
  changed_at: MOVED_AT,
  ...over,
});

const doc = (over: Partial<CaseDocumentRow> = {}): CaseDocumentRow => ({
  account_id: ACC,
  case_id: CASE,
  doc_key: 'salary_certificate',
  status: 'requested',
  updated_at: BEFORE,
  ...over,
});

const task = (over: Partial<CaseTaskRow> = {}): CaseTaskRow => ({
  id: 'task-1',
  account_id: ACC,
  case_id: CASE,
  status: 'open',
  created_at: BEFORE,
  ...over,
});

const file = (over: Partial<CaseFileRow> = {}): CaseFileRow => ({
  id: 'file-1',
  account_id: ACC,
  case_id: CASE,
  customer_document_id: 'cdoc-1',
  doc_key: 'passport',
  status: 'passed',
  expires_on: null,
  passed_at: MOVED_AT,
  classified_by: 'coordinator-1',
  registered_by: 'agent-1',
  ...over,
});

const caseRow = (over: Partial<CaseContactRow> = {}): CaseContactRow => ({
  id: CASE,
  account_id: ACC,
  contact_id: 'contact-a',
  ...over,
});

const custDoc = (
  over: Partial<CustomerDocumentRow> = {}
): CustomerDocumentRow => ({
  id: 'cdoc-1',
  account_id: ACC,
  contact_id: 'contact-b',
  ...over,
});

describe('CHECKED_STAGES', () => {
  it('is Approved plus every final stage, once each', () => {
    expect(CHECKED_STAGES).toContain('Approved');
    for (const s of FINAL_STAGES) expect(CHECKED_STAGES).toContain(s);
    expect(new Set(CHECKED_STAGES).size).toBe(CHECKED_STAGES.length);
  });
});

describe('case_stage_docs_missing', () => {
  it('finds a move to Approved with a requested and a rejected document', () => {
    const f = stageDocsMissing.check(change(), [
      doc({ doc_key: 'salary_certificate' }),
      doc({ doc_key: 'bank_statement', status: 'rejected' }),
      doc({ doc_key: 'passport', status: 'received' }),
    ]);
    expect(f).toEqual({
      checkKey: 'case_stage_docs_missing',
      accountId: ACC,
      caseId: CASE,
      sourceTable: 'case_stage_history',
      sourceId: '41',
      makerUserId: 'agent-1',
      evidence: {
        to_stage: 'Approved',
        doc_count: 2,
        doc_keys: ['bank_statement', 'salary_certificate'],
      },
    });
  });

  it('checks Funded too', () => {
    expect(
      stageDocsMissing.check(change({ to_stage: 'Funded' }), [doc()])
    ).not.toBeNull();
  });

  it.each(['Submitted', 'Unfunded', 'Declined', 'Withdrawn', 'Closed'])(
    'ignores a move to %s',
    (stage) => {
      expect(stageDocsMissing.check(change({ to_stage: stage }), [doc()])).toBe(
        null
      );
    }
  );

  it('finds nothing when every document is in', () => {
    expect(
      stageDocsMissing.check(change(), [doc({ status: 'received' })])
    ).toBeNull();
    expect(stageDocsMissing.check(change(), [])).toBeNull();
  });

  it('ignores a document requested only after the move', () => {
    expect(
      stageDocsMissing.check(change(), [doc({ updated_at: AFTER })])
    ).toBeNull();
    // At the same instant counts: it was missing when the case moved.
    expect(
      stageDocsMissing.check(change(), [doc({ updated_at: MOVED_AT })])
    ).not.toBeNull();
  });

  it("never reads another case's or another workspace's documents", () => {
    expect(
      stageDocsMissing.check(change(), [
        doc({ case_id: 'case-2' }),
        doc({ account_id: OTHER_ACC }),
      ])
    ).toBeNull();
  });

  it('keeps a move no person made, with no maker', () => {
    expect(
      stageDocsMissing.check(change({ actor_id: null }), [doc()])?.makerUserId
    ).toBeNull();
  });

  it('caps the listed keys but counts them all', () => {
    const many = Array.from({ length: EVIDENCE_LIST_MAX + 5 }, (_, i) =>
      doc({ doc_key: `doc_${String(i).padStart(3, '0')}` })
    );
    const f = stageDocsMissing.check(change(), many)!;
    expect(f.evidence.doc_count).toBe(EVIDENCE_LIST_MAX + 5);
    expect(f.evidence.doc_keys).toHaveLength(EVIDENCE_LIST_MAX);
    expect(JSON.stringify(f.evidence).length).toBeLessThan(4000);
  });

  describe('stillFails', () => {
    const finding = stageDocsMissing.check(change(), [
      doc({ doc_key: 'salary_certificate' }),
      doc({ doc_key: 'bank_statement', status: 'rejected' }),
    ])!;

    it('while any named document is still requested or rejected', () => {
      expect(
        stageDocsMissing.stillFails(finding, [
          doc({ doc_key: 'salary_certificate', status: 'received' }),
          doc({ doc_key: 'bank_statement', status: 'requested' }),
        ])
      ).toBe(true);
    });

    it('not once every named document is in', () => {
      expect(
        stageDocsMissing.stillFails(finding, [
          doc({ doc_key: 'salary_certificate', status: 'received' }),
          doc({ doc_key: 'bank_statement', status: 'received' }),
          // Not named in the finding: a later request is not this change's.
          doc({ doc_key: 'other', status: 'requested' }),
        ])
      ).toBe(false);
      expect(stageDocsMissing.stillFails(finding, [])).toBe(false);
    });

    it("not on another workspace's rows", () => {
      expect(
        stageDocsMissing.stillFails(finding, [
          doc({ account_id: OTHER_ACC, doc_key: 'bank_statement' }),
        ])
      ).toBe(false);
    });

    it('not on evidence without a key list', () => {
      expect(
        stageDocsMissing.stillFails({ ...finding, evidence: {} }, [doc()])
      ).toBe(false);
    });
  });
});

describe('case_final_open_tasks', () => {
  it.each([...FINAL_STAGES])('finds a move to %s with open tasks', (stage) => {
    const f = finalOpenTasks.check(change({ to_stage: stage }), [
      task({ id: 'task-2', status: 'blocked' }),
      task({ id: 'task-1' }),
      task({ id: 'task-3', status: 'done' }),
    ]);
    expect(f).toEqual({
      checkKey: 'case_final_open_tasks',
      accountId: ACC,
      caseId: CASE,
      sourceTable: 'case_stage_history',
      sourceId: '41',
      makerUserId: 'agent-1',
      evidence: {
        to_stage: stage,
        task_count: 2,
        task_ids: ['task-1', 'task-2'],
      },
    });
  });

  it('ignores Approved: it is an open stage', () => {
    expect(finalOpenTasks.check(change(), [task()])).toBeNull();
    expect(
      finalOpenTasks.check(change({ to_stage: 'Submitted' }), [task()])
    ).toBeNull();
  });

  it('finds nothing when every task is done', () => {
    expect(
      finalOpenTasks.check(change({ to_stage: 'Funded' }), [
        task({ status: 'done' }),
      ])
    ).toBeNull();
  });

  it('ignores a task created after the move', () => {
    expect(
      finalOpenTasks.check(change({ to_stage: 'Funded' }), [
        task({ created_at: AFTER }),
      ])
    ).toBeNull();
  });

  it("never reads another case's or another workspace's tasks", () => {
    expect(
      finalOpenTasks.check(change({ to_stage: 'Closed' }), [
        task({ case_id: 'case-2' }),
        task({ account_id: OTHER_ACC }),
      ])
    ).toBeNull();
  });

  describe('stillFails', () => {
    const finding = finalOpenTasks.check(change({ to_stage: 'Funded' }), [
      task({ id: 'task-1' }),
    ])!;

    it('while a named task is open or blocked', () => {
      expect(finalOpenTasks.stillFails(finding, [task()])).toBe(true);
      expect(
        finalOpenTasks.stillFails(finding, [task({ status: 'blocked' })])
      ).toBe(true);
    });

    it('not once it is done, gone, or only another task is open', () => {
      expect(
        finalOpenTasks.stillFails(finding, [task({ status: 'done' })])
      ).toBe(false);
      expect(finalOpenTasks.stillFails(finding, [])).toBe(false);
      expect(finalOpenTasks.stillFails(finding, [task({ id: 'task-9' })])).toBe(
        false
      );
    });
  });
});

describe('case_file_wrong_contact', () => {
  it('finds a file whose document belongs to another customer', () => {
    expect(fileWrongContact.check(file(), caseRow(), custDoc())).toEqual({
      checkKey: 'case_file_wrong_contact',
      accountId: ACC,
      caseId: CASE,
      sourceTable: 'case_document_files',
      sourceId: 'file-1',
      makerUserId: 'agent-1',
      evidence: {
        file_id: 'file-1',
        doc_key: 'passport',
        case_contact_id: 'contact-a',
        document_contact_id: 'contact-b',
      },
    });
  });

  it('the maker is who registered it, also before it is classified', () => {
    const f = fileWrongContact.check(
      file({
        status: 'unclassified',
        doc_key: null,
        classified_by: null,
        registered_by: 'agent-7',
      }),
      caseRow(),
      custDoc()
    );
    expect(f?.makerUserId).toBe('agent-7');
    expect(f?.evidence.doc_key).toBeNull();
  });

  it('finds nothing when the customers match', () => {
    expect(
      fileWrongContact.check(
        file(),
        caseRow(),
        custDoc({ contact_id: 'contact-a' })
      )
    ).toBeNull();
  });

  it('finds nothing when either customer is unknown', () => {
    expect(
      fileWrongContact.check(file(), caseRow({ contact_id: null }), custDoc())
    ).toBeNull();
    expect(
      fileWrongContact.check(file(), caseRow(), custDoc({ contact_id: null }))
    ).toBeNull();
  });

  it('finds nothing without the case or the document', () => {
    expect(fileWrongContact.check(file(), null, custDoc())).toBeNull();
    expect(fileWrongContact.check(file(), caseRow(), null)).toBeNull();
    expect(
      fileWrongContact.check(
        file({ customer_document_id: null }),
        caseRow(),
        custDoc()
      )
    ).toBeNull();
  });

  it('never compares rows of another case, document or workspace', () => {
    expect(
      fileWrongContact.check(file(), caseRow({ id: 'case-2' }), custDoc())
    ).toBeNull();
    expect(
      fileWrongContact.check(
        file(),
        caseRow({ account_id: OTHER_ACC }),
        custDoc()
      )
    ).toBeNull();
    expect(
      fileWrongContact.check(file(), caseRow(), custDoc({ id: 'cdoc-2' }))
    ).toBeNull();
    expect(
      fileWrongContact.check(
        file(),
        caseRow(),
        custDoc({ account_id: OTHER_ACC })
      )
    ).toBeNull();
  });

  it('ignores a superseded file', () => {
    expect(
      fileWrongContact.check(
        file({ status: 'superseded' }),
        caseRow(),
        custDoc()
      )
    ).toBeNull();
  });

  describe('stillFails', () => {
    it('while the customers still differ', () => {
      expect(fileWrongContact.stillFails(file(), caseRow(), custDoc())).toBe(
        true
      );
    });

    it('not once the file is gone, superseded, or the customers match', () => {
      expect(fileWrongContact.stillFails(null, caseRow(), custDoc())).toBe(
        false
      );
      expect(
        fileWrongContact.stillFails(
          file({ status: 'superseded' }),
          caseRow(),
          custDoc()
        )
      ).toBe(false);
      expect(
        fileWrongContact.stillFails(
          file(),
          caseRow({ contact_id: 'contact-b' }),
          custDoc()
        )
      ).toBe(false);
    });
  });
});

describe('case_file_expired_passed', () => {
  it('finds a file that passed after its expiry date', () => {
    expect(
      fileExpiredPassed.check(
        file({ expires_on: '2026-12-09', passed_at: '2026-12-10T10:00:00Z' })
      )
    ).toEqual({
      checkKey: 'case_file_expired_passed',
      accountId: ACC,
      caseId: CASE,
      sourceTable: 'case_document_files',
      sourceId: 'file-1',
      makerUserId: 'coordinator-1',
      evidence: {
        file_id: 'file-1',
        doc_key: 'passport',
        expires_on: '2026-12-09',
        passed_at: '2026-12-10T10:00:00Z',
      },
    });
  });

  it('a document valid through the day it passed is fine', () => {
    expect(
      fileExpiredPassed.check(
        file({ expires_on: '2026-12-10', passed_at: '2026-12-10T10:00:00Z' })
      )
    ).toBeNull();
  });

  it('reads the day it passed in Dubai, not UTC', () => {
    // 21:00 UTC on the 9th is 01:00 on the 10th in Dubai.
    expect(dubaiDate('2026-12-09T21:00:00Z')).toBe('2026-12-10');
    expect(
      fileExpiredPassed.check(
        file({ expires_on: '2026-12-09', passed_at: '2026-12-09T21:00:00Z' })
      )
    ).not.toBeNull();
    // 19:59 UTC on the 9th is still the 9th in Dubai.
    expect(
      fileExpiredPassed.check(
        file({ expires_on: '2026-12-09', passed_at: '2026-12-09T19:59:00Z' })
      )
    ).toBeNull();
  });

  it('only a passed file, with both dates', () => {
    const expired = { expires_on: '2026-01-01' };
    for (const status of ['pending_checks', 'failed', 'superseded']) {
      expect(fileExpiredPassed.check(file({ ...expired, status }))).toBeNull();
    }
    expect(fileExpiredPassed.check(file({ expires_on: null }))).toBeNull();
    expect(
      fileExpiredPassed.check(file({ ...expired, passed_at: null }))
    ).toBeNull();
    expect(
      fileExpiredPassed.check(file({ ...expired, passed_at: 'not a date' }))
    ).toBeNull();
  });

  it('falls back to who registered it when the intake classified it', () => {
    expect(
      fileExpiredPassed.check(
        file({ expires_on: '2026-01-01', classified_by: null })
      )?.makerUserId
    ).toBe('agent-1');
    expect(
      fileExpiredPassed.check(
        file({
          expires_on: '2026-01-01',
          classified_by: null,
          registered_by: null,
        })
      )?.makerUserId
    ).toBeNull();
  });

  describe('stillFails', () => {
    it('while it is still passed and expired', () => {
      expect(
        fileExpiredPassed.stillFails(file({ expires_on: '2026-01-01' }))
      ).toBe(true);
    });

    it('not once it is gone, re-checked or re-dated', () => {
      expect(fileExpiredPassed.stillFails(null)).toBe(false);
      expect(
        fileExpiredPassed.stillFails(
          file({ expires_on: '2026-01-01', status: 'pending_checks' })
        )
      ).toBe(false);
      expect(
        fileExpiredPassed.stillFails(file({ expires_on: '2030-01-01' }))
      ).toBe(false);
    });
  });
});
