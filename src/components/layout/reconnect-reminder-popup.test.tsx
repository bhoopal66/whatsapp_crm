import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';

import {
  ReconnectReminderCardView,
  type ReconnectReminderCardViewProps,
} from './reconnect-reminder-popup';

// The view is the only part a node render can reach. When it shows is
// lib/whatsapp/reconnect-popup.test.ts.

function render(over: Partial<ReconnectReminderCardViewProps> = {}) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <ReconnectReminderCardView
        name="Sales (…4567)"
        onReconnect={vi.fn()}
        onLater={vi.fn()}
        {...over}
      />
    </NextIntlClientProvider>
  );
}

describe('ReconnectReminderCardView', () => {
  it('announces itself as an alert dialog, labelled by its title', () => {
    const html = render();
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('data-reconnect-reminder');
    expect(html).toContain('Your WhatsApp is disconnected');
  });

  it('takes focus on the card, never on a button an Enter would press', () => {
    const html = render();
    expect(html).toMatch(/role="alertdialog"[^>]*tabindex="-1"/);
    expect(html.toLowerCase()).not.toContain('autofocus');
  });

  it('names the number, the steps and both answers', () => {
    const html = render();
    expect(html).toContain('Sales (…4567)');
    expect(html).toContain('Linked devices');
    expect(html).toContain('Reconnect now');
    expect(html).toContain('Later');
  });

  it('falls back to a generic line without a name', () => {
    const html = render({ name: '' });
    expect(html).toContain('Your WhatsApp number is no longer linked');
  });

  it('moves only when motion is welcome', () => {
    const html = render();
    expect(html).not.toMatch(/(^|\s)animate-in/);
    expect(html).toContain('motion-safe:animate-in');
  });
});
