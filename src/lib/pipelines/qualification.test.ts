import { expect, it } from 'vitest';

import {
  QUALIFICATION_CRITERIA,
  QUALIFICATION_STATUSES,
  isQualificationCriterion,
  isQualificationStatus,
  qualificationScore,
} from './qualification';

it('recognises the criteria and statuses', () => {
  expect(isQualificationCriterion('budget')).toBe(true);
  expect(isQualificationCriterion('vibes')).toBe(false);
  expect(isQualificationStatus('unknown')).toBe(true);
  expect(isQualificationStatus('maybe')).toBe(false);
});

it('scores the yeses out of six', () => {
  expect(
    qualificationScore([{ status: 'yes' }, { status: 'no' }, { status: 'yes' }])
  ).toEqual({ yes: 2, of: 6 });
});

it('the lists match 478s CHECKs', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(
    'supabase/migrations/478_deal_qualification.sql',
    'utf8'
  );
  const list = (re: RegExp) =>
    [...re.exec(sql)![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  expect(list(/CHECK \(criterion IN \(([^)]*)\)\)/)).toEqual([
    ...QUALIFICATION_CRITERIA,
  ]);
  expect(list(/CHECK \(status IN \(([^)]*)\)\)/)).toEqual([
    ...QUALIFICATION_STATUSES,
  ]);
});
