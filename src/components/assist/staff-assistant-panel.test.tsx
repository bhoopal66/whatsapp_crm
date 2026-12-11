import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import {
  STAFF_ASSIST_ERROR_CODES,
  STAFF_ASSIST_TOOLS,
} from '@/lib/staff-assist/client';

// The dialog is portalled, which a server render drops: render its
// content in place, only while it is open, as the real one does.
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-dialog>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => (
    <p>{children}</p>
  ),
}));

import { StaffAssistantPanel } from './staff-assistant-panel';

function render(open: boolean) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <StaffAssistantPanel
        open={open}
        onOpenChange={() => {}}
        initialQuestion="Where is Asha's case?"
      />
    </NextIntlClientProvider>
  );
}

describe('StaffAssistantPanel', () => {
  it('renders nothing while closed', () => {
    expect(render(false)).not.toContain(en.StaffAssistant.title);
  });

  it('opens on its title, read-only line and the switch loading', () => {
    const html = render(true);
    expect(html).toContain(en.StaffAssistant.title);
    expect(html).toContain(en.StaffAssistant.readOnly);
    expect(html).toContain(en.StaffAssistant.loading);
    // Nothing to type into before the switch says it may be used.
    expect(html).not.toContain('<textarea');
  });
});

describe('StaffAssistant strings', () => {
  it.each([
    ['en', en],
    ['ar', ar],
    ['ko', ko],
  ])(
    '%s has a message for every failure and a label for every tool',
    (_, m) => {
      const s = m.StaffAssistant as unknown as {
        errors: Record<string, string>;
        tools: Record<string, string>;
      };
      for (const f of [...STAFF_ASSIST_ERROR_CODES, 'generic'])
        expect(s.errors[f], f).toBeTruthy();
      for (const tool of STAFF_ASSIST_TOOLS) expect(s.tools[tool]).toBeTruthy();
    }
  );
});
