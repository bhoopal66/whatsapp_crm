import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type {
  AutomationNumberInfo,
  AutomationNumberResponse,
} from '@/lib/staff-alerts/types';

import en from '../../../messages/en.json';
import { AutomationNumberCard } from './automation-number-card';

const t = en.StaffAlerts.automationNumber;
const number: AutomationNumberInfo = {
  id: 'n1',
  label: 'Robot',
  phone: '971500000009',
  status: 'connected',
  linked: true,
  fallback: false,
  note: null,
};

function show(info: AutomationNumberResponse | null) {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dubai">
      <AutomationNumberCard info={info} onChange={vi.fn()} onReload={vi.fn()} />
    </NextIntlClientProvider>
  );
  const plain = (s: string) =>
    s.replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'");
  return {
    html,
    text: plain(html),
    buttons: [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)]
      .map((m) => plain(m[1]))
      .filter(Boolean),
  };
}

describe('AutomationNumberCard', () => {
  it('offers a scan when there is no number', () => {
    const card = show({ configured: true, number: null });
    expect(card.text).toContain(t.intro);
    expect(card.buttons).toEqual([t.scan]);
    expect(card.html).not.toMatch(/<button[^>]* disabled=""/);
  });

  it('explains why nothing can be scanned on this server', () => {
    const card = show({ configured: false, number: null });
    expect(card.html).toMatch(/<button[^>]* disabled=""/);
    expect(card.text).toContain(en.Settings.numbers.openwa.notConfigured);
  });

  it('waits for the scan of a number that was never linked', () => {
    const card = show({
      configured: true,
      number: {
        ...number,
        linked: false,
        phone: null,
        status: 'disconnected',
      },
    });
    expect(card.text).toContain(t.waiting);
    expect(card.text).not.toContain(t.disconnected);
    expect(card.buttons).toEqual([t.scanCode, t.remove]);
  });

  it('names the connected number', () => {
    const card = show({ configured: true, number });
    expect(card.text).toContain('Robot');
    expect(card.html).toMatch(/<span dir="ltr"[^>]*>\+971500000009</);
    for (const line of [t.connected, t.sendsAll, t.fallback, t.replies])
      expect(card.text).toContain(line);
    expect(card.buttons).toEqual([t.remove]);
  });

  it('says what a disconnected number means, by its switch', () => {
    const down = { ...number, status: 'disconnected' as const };
    const off = show({ configured: true, number: down });
    expect(off.text).toContain(t.disconnected);
    expect(off.text).toContain(t.nothingSent);
    expect(off.text).not.toContain(t.othersSend);
    expect(off.text).toContain(t.replies);
    expect(off.buttons).toEqual([t.scanAgain, t.remove]);

    const on = show({ configured: true, number: { ...down, fallback: true } });
    expect(on.text).toContain(t.othersSend);
    expect(on.text).not.toContain(t.nothingSent);
  });

  it('keeps to its own line when it could not be read', () => {
    const card = show(null);
    expect(card.text).toContain(t.loadFailed);
    expect(card.buttons).toEqual([t.retry]);
  });
});
