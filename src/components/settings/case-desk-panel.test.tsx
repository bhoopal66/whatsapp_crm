import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const auth = vi.hoisted(() => ({
  value: { accountId: 'a', accountRole: 'admin' as string | null },
}));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => auth.value }));
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('@/components/desk/cover-card', () => ({
  CoverRolesEditor: () => null,
}));
vi.mock('@/components/desk/desk-codes', () => ({ DeskCodes: () => null }));
vi.mock('@/components/desk/digest-settings', () => ({
  DigestSettings: () => null,
}));
vi.mock('@/components/desk/routing-settings', () => ({
  RoutingSettings: () => null,
}));
vi.mock('@/components/settings/csat-settings-card', () => ({
  CsatSettingsCard: () => null,
}));
vi.mock('@/components/settings/suggestion-agreement-card', () => ({
  SuggestionAgreementCard: () => <div data-testid="agreement-card" />,
}));

import { CaseDeskPanel } from './case-desk-panel';

const html = (role: string | null) => {
  auth.value = { accountId: 'a', accountRole: role };
  return renderToStaticMarkup(<CaseDeskPanel />);
};

describe('CaseDeskPanel suggestion agreement card', () => {
  it.each(['owner', 'admin'])('shows the card to %s', (role) => {
    expect(html(role)).toContain('agreement-card');
  });
  it.each(['team_leader', 'agent', 'viewer', 'bank_guest', null])(
    'hides the card from %s',
    (role) => {
      expect(html(role)).not.toContain('agreement-card');
    }
  );
});
