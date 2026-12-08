import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import type { Message } from '@/types';

import { MessageBubble } from './message-bubble';

/**
 * A customer's attachment whose file never came through (2026-12-07: two
 * forwarded PDFs WhatsApp never handed to the gateway). The bubble used to
 * say only "unavailable"; it now says what staff can do about it.
 */

const BASE: Message = {
  id: 'm-1',
  conversation_id: 'c-1',
  sender_type: 'customer',
  content_type: 'document',
  content_text: 'statement.pdf',
  media_type: 'application/pdf',
  status: 'delivered',
  created_at: '2026-12-07T14:34:00Z',
};

function render(message: Message, locale: 'en' | 'ar' = 'en') {
  return renderToStaticMarkup(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === 'ar' ? ar : en}
      timeZone="Asia/Dubai"
    >
      <MessageBubble message={message} />
    </NextIntlClientProvider>
  );
}

describe('an attachment with no file', () => {
  it('tells staff to ask the customer for a document again, by its name', () => {
    const html = render(BASE);
    expect(html).toContain(
      'statement.pdf did not come through. Ask the customer to send it again.'
    );
    expect(html).not.toContain('unavailable');
  });

  it.each([
    ['image', 'Photo'],
    ['video', 'Video'],
    ['audio', 'Audio'],
  ] as const)('says the same for a customer’s %s', (content_type, label) => {
    const html = render({ ...BASE, content_type, content_text: undefined });
    expect(html).toContain(
      `${label} did not come through. Ask the customer to send it again.`
    );
  });

  it('names a document with no caption or file name as a document', () => {
    expect(render({ ...BASE, content_text: undefined })).toContain(
      'Document did not come through.'
    );
  });

  it('keeps the plain wording on our own sends: there is no customer to ask', () => {
    for (const sender_type of ['agent', 'bot'] as const) {
      const html = render({ ...BASE, sender_type });
      expect(html).toContain('statement.pdf unavailable');
      expect(html).not.toContain('Ask the customer');
    }
  });

  it('shows the file, not the notice, once the message has one', () => {
    const html = render({
      ...BASE,
      media_url: 'https://db.example.com/storage/v1/object/public/x.pdf',
    });
    expect(html).not.toContain('did not come through');
    expect(html).toContain('statement.pdf');
  });

  it('says it in Arabic too', () => {
    expect(render(BASE, 'ar')).toContain(
      'statement.pdf لم يصل. اطلب من العميل إرساله مرة أخرى.'
    );
  });
});
