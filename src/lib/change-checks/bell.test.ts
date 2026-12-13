import { describe, expect, it } from 'vitest';

import { changeCheckBell } from './bell';
import { CHANGE_CHECK_KEYS } from './keys';

describe('changeCheckBell', () => {
  it('words every check for both recipients', () => {
    for (const checkKey of CHANGE_CHECK_KEYS) {
      for (const who of ['maker', 'checker'] as const) {
        const b = changeCheckBell({ checkKey, evidence: {} }, who, null, false);
        expect(b.title.length).toBeGreaterThan(0);
        expect(b.body).toMatch(/\ba case\b/i);
      }
    }
  });

  it('names the case by its reference and lists a few doc keys', () => {
    const b = changeCheckBell(
      {
        checkKey: 'case_stage_docs_missing',
        evidence: {
          to_stage: 'Funded',
          doc_count: 7,
          doc_keys: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
        },
      },
      'maker',
      'SUB-26-00001',
      true
    );
    expect(b.title).toBe('Check your change: documents missing at Funded');
    expect(b.body).toBe(
      'Case SUB-26-00001 was moved to Funded while 7 documents were still ' +
        'requested or rejected: a, b, c, d, e and 2 more. Please put it ' +
        'right; the person who checks your work was told too.'
    );
  });

  it('says the other side was told only when they were', () => {
    const f = {
      checkKey: 'case_final_open_tasks' as const,
      evidence: { to_stage: 'Closed', task_count: 1 },
    };
    expect(changeCheckBell(f, 'checker', 'R-1', true).body).toBe(
      'Case R-1 was moved to Closed with 1 task still open or blocked. ' +
        'You check this work; the person who made the change was told too.'
    );
    expect(changeCheckBell(f, 'checker', 'R-1', false).body).not.toContain(
      'told'
    );
  });

  it('words the file checks from codes and dates only', () => {
    expect(
      changeCheckBell(
        {
          checkKey: 'case_file_expired_passed',
          evidence: { doc_key: 'passport', expires_on: '2026-01-01' },
        },
        'maker',
        'R-1',
        false
      ).body
    ).toBe(
      'A passport file on case R-1 passed although it expired on ' +
        '2026-01-01. Please put it right.'
    );
    expect(
      changeCheckBell(
        { checkKey: 'case_file_wrong_contact', evidence: { doc_key: 'eid' } },
        'checker',
        'R-1',
        false
      ).body
    ).toBe(
      'A file filed to case R-1 as eid belongs to a different customer ' +
        'than the case. You check this work.'
    );
  });
});
