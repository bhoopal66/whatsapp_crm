import { describe, expect, it } from 'vitest';

import {
  isRescanDecision,
  parseFileRescans,
  parseRescansBody,
  rescansFor,
} from './rescans';

const F3 = '00000000-0000-4000-8000-000000000003';
const F2 = '00000000-0000-4000-8000-000000000002';
const F1 = '00000000-0000-4000-8000-000000000001';

const row = (over: Record<string, unknown> = {}) => ({
  file_id: F3,
  question_id: 'J9a',
  compared_file_id: F2,
  compared_version: 2,
  band: 'strong',
  human_decision: null,
  ...over,
});

describe('parseFileRescans', () => {
  it('keeps a shown re-scan answer as the screen needs it', () => {
    expect(parseFileRescans([row()])).toEqual([
      {
        fileId: F3,
        questionId: 'J9a',
        comparedFileId: F2,
        comparedVersion: 2,
        band: 'strong',
        decision: null,
      },
    ]);
    expect(
      parseFileRescans([row({ human_decision: 'no', band: 'possible' })])[0]
    ).toMatchObject({ band: 'possible', decision: 'no' });
  });

  it('fails closed on anything the database should never send', () => {
    expect(parseFileRescans(null)).toEqual([]);
    expect(
      parseFileRescans([
        row({ band: 'none' }),
        row({ question_id: 'J1' }),
        row({ file_id: 'x' }),
        row({ compared_file_id: null }),
        row({ human_decision: 'maybe' }),
        'junk',
      ])
    ).toEqual([]);
  });

  it('keeps one hint per file and earlier version', () => {
    expect(parseFileRescans([row(), row({ question_id: 'J9b' })])).toHaveLength(
      1
    );
    expect(
      parseFileRescans([
        row(),
        row({ compared_file_id: F1, compared_version: 1 }),
      ])
    ).toHaveLength(2);
  });

  it('reads a version it cannot trust as unknown', () => {
    expect(
      parseFileRescans([row({ compared_version: 'two' })])[0].comparedVersion
    ).toBeNull();
  });
});

describe('parseRescansBody', () => {
  it('reads the route answer back through the same rules', () => {
    expect(
      parseRescansBody({
        rescans: [
          {
            fileId: F3,
            questionId: 'J9a',
            comparedFileId: F2,
            comparedVersion: 2,
            band: 'possible',
            decision: 'yes',
          },
          { fileId: F3, questionId: 'J9a', band: 'none' },
        ],
      })
    ).toEqual([
      {
        fileId: F3,
        questionId: 'J9a',
        comparedFileId: F2,
        comparedVersion: 2,
        band: 'possible',
        decision: 'yes',
      },
    ]);
    expect(parseRescansBody({ error: 'Not allowed' })).toEqual([]);
  });
});

describe('rescansFor', () => {
  it('keeps only the given files, in their order, newest comparison first', () => {
    const all = parseFileRescans([
      row({ compared_file_id: F1, compared_version: 1 }),
      row(),
      row({ file_id: F2, compared_file_id: F1, compared_version: 1 }),
    ]);
    expect(rescansFor(all, [F3]).map((r) => r.comparedVersion)).toEqual([2, 1]);
    expect(rescansFor(all, [F2, F3]).map((r) => r.fileId)).toEqual([
      F2,
      F3,
      F3,
    ]);
    expect(rescansFor(all, [])).toEqual([]);
  });
});

describe('isRescanDecision', () => {
  it('admits yes and no only', () => {
    expect(['yes', 'no', 'maybe', null].map(isRescanDecision)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
