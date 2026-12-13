import { describe, expect, it } from 'vitest';
import { CHANGE_CHECK_KEYS } from './keys';
import { switchesFromRows } from './settings';

describe('switchesFromRows', () => {
  it('turns every check on when the workspace has no rows', () => {
    const s = switchesFromRows([]);
    for (const k of CHANGE_CHECK_KEYS) expect(s[k]).toBe(true);
    expect(switchesFromRows(null)).toEqual(s);
  });

  it('takes a stored switch, and leaves the others on', () => {
    const s = switchesFromRows([
      { check_key: 'case_final_open_tasks', enabled: false },
    ]);
    expect(s.case_final_open_tasks).toBe(false);
    expect(s.case_stage_docs_missing).toBe(true);
  });

  it('ignores unknown keys and malformed rows', () => {
    const s = switchesFromRows([
      { check_key: 'not_a_check', enabled: false },
      { check_key: 'case_file_wrong_contact', enabled: 'no' },
      { check_key: null, enabled: false },
    ]);
    expect(Object.keys(s).sort()).toEqual([...CHANGE_CHECK_KEYS].sort());
    expect(s.case_file_wrong_contact).toBe(true);
  });
});
