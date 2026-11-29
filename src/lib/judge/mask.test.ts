import { describe, expect, it } from 'vitest';

import { maskClip, maskForJudge } from './mask';
import { markSpans } from './spans';
import { leaks, PII_TEXT } from './test-fixtures';

describe('maskForJudge', () => {
  it('masks passport, Emirates ID, IBAN and date of birth', () => {
    const out = maskForJudge(PII_TEXT).text;
    expect(leaks(out)).toEqual([]);
    expect(out).toContain('[DOB]');
    expect(out).toContain('[EID]');
    expect(out).toContain('[IBAN]');
    expect(out).toMatch(/\[(PASSPORT|DOC)\]/);
  });

  it('keeps what a judgment needs: labels and an expiry date', () => {
    const out = maskForJudge(PII_TEXT).text;
    expect(out).toContain('TRADE LICENCE');
    expect(out).toContain('Expiry Date: 14/05/2027');
  });

  it('masks Arabic-Indic digits too', () => {
    const out = maskForJudge('الهوية ٧٨٤-١٩٨٥-١٢٣٤٥٦٧-١').text;
    expect(out).toContain('[EID]');
    expect(out).not.toMatch(/1234567/);
  });

  it('clips before and after', () => {
    expect(maskClip('x'.repeat(5000), 100).length).toBeLessThanOrEqual(100);
    expect(maskClip(null, 10)).toBe('');
  });
});

describe('J8 spans', () => {
  it('replaces candidates by markers and never offers a date of birth', () => {
    const m = markSpans(
      'Licence No: CN-1234567\nTrade Name: Kite General Trading L.L.C\nExpiry Date: 14/05/2027\nDate of birth: 12/03/1985'
    );
    const values = m.spans.map((s) => s.value);
    expect(values).toContain('CN-1234567');
    expect(values).toContain('14/05/2027');
    expect(values).not.toContain('12/03/1985');
    expect(values.some((v) => v.includes('Kite General Trading'))).toBe(true);
    for (const s of m.spans) expect(m.text).toContain(`[[${s.key}]]`);
    expect(m.text).not.toContain('CN-1234567');
  });
});
