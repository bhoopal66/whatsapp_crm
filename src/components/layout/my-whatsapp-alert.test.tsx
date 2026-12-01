import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
// The dialog is closed until the pill is clicked; nothing of it renders.
vi.mock('@/components/settings/openwa-connect-dialog', () => ({
  OpenWAConnectDialog: () => null,
}));

import { MyWhatsAppAlert, MyWhatsAppAlertPill } from './my-whatsapp-alert';

describe('MyWhatsAppAlertPill', () => {
  const html = renderToStaticMarkup(<MyWhatsAppAlertPill onClick={() => {}} />);

  it('is a button named for what to do, also as its tooltip', () => {
    expect(html).toMatch(/^<button type="button"/);
    expect(html).toContain('aria-label="myWhatsAppDisconnectedHint"');
    expect(html).toContain('title="myWhatsAppDisconnectedHint"');
  });

  it('keeps its text for wide screens, icon and dot on narrow ones', () => {
    expect(html).toContain(
      '<span class="hidden whitespace-nowrap sm:inline">myWhatsAppDisconnected</span>'
    );
  });

  it('wears the destructive colours and moves only for motion-safe users', () => {
    expect(html).toContain('bg-destructive-soft text-destructive');
    expect(html).toContain('motion-safe:animate-ping');
    expect(html).toContain(
      'motion-safe:animate-[wa-alert-nudge_6s_ease-in-out_infinite]'
    );
    expect(html).not.toMatch(/(?<!motion-safe:)animate-/);
  });
});

describe('MyWhatsAppAlert', () => {
  it('shows nothing before its number is read', () => {
    expect(renderToStaticMarkup(<MyWhatsAppAlert />)).toBe('');
  });
});
