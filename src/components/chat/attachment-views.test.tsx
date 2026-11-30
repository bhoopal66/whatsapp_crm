import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ChatAttachment } from '@/lib/chat';

// The chip reads its labels and the workspace's client through hooks; on
// the server render they only need to answer, not do anything.
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('./chat-context', () => ({
  useChatWorkspaceContext: () => ({ sb: {} }),
}));

import { ChatFileChip } from './attachment-views';

const file = (o: Partial<ChatAttachment> = {}): ChatAttachment => ({
  id: 'f1',
  messageId: 'm1',
  storagePath: 'account-a1/chat/c1/report.pdf',
  name: 'report.pdf',
  mime: 'application/pdf',
  bytes: 2048,
  kind: 'file',
  durationMs: null,
  ...o,
});

const buttons = (html: string) => html.match(/<button\b[^>]*>/g) ?? [];

describe('ChatFileChip', () => {
  it('has a Download button beside a PDF, whose chip opens it in a tab', () => {
    const html = renderToStaticMarkup(<ChatFileChip a={file()} />);
    const [chip, download] = buttons(html);
    expect(buttons(html)).toHaveLength(2);
    expect(chip).toContain('title="open"');
    expect(download).toContain('aria-label="download"');
  });

  it('has the Download button for every kind of file', () => {
    for (const a of [
      file({ name: 'sheet.xlsx', mime: 'application/vnd.ms-excel' }),
      file({ name: 'notes.txt', mime: 'text/plain' }),
      file({ name: 'bundle.zip', mime: 'application/zip' }),
    ]) {
      const html = renderToStaticMarkup(<ChatFileChip a={a} />);
      expect(html, a.name).toContain('aria-label="download"');
      expect(html, a.name).toContain(a.name);
    }
  });
});
