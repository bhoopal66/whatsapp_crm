import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('next-intl', () => ({
  useTranslations: () => (k: string, v?: Record<string, unknown>) =>
    v ? `${k}:${JSON.stringify(v)}` : k,
}));

import { SuggestionAgreementView } from './suggestion-agreement-card';

const base = {
  since: '',
  until: '',
  shown: 0,
  sameCase: 0,
  differentCase: 0,
  newCase: 0,
  rejected: 0,
};
const html = (a: typeof base) =>
  renderToStaticMarkup(<SuggestionAgreementView agreement={a} />);

describe('SuggestionAgreementView', () => {
  it('says no decisions yet, never 0%, when nothing was decided', () => {
    const out = html({ ...base, shown: 4 });
    expect(out).toContain('none');
    expect(out).not.toContain('share');
  });
  it('shows the share over all decided outcomes, rejected included', () => {
    const out = html({
      ...base,
      sameCase: 3,
      differentCase: 1,
      newCase: 1,
      rejected: 3,
    });
    expect(out).toContain('{&quot;percent&quot;:38}');
    expect(out).toContain('advice');
  });
  it('shows the four counts', () => {
    const out = html({ ...base, sameCase: 7, rejected: 2 });
    expect(out).toContain('>7<');
    expect(out).toContain('>2<');
  });
});
