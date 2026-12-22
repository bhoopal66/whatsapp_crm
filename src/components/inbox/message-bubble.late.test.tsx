import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import type { Message } from '@/types';

import { MessageBubble } from './message-bubble';

const BASE: Message = {
  id: 'm-1',
  conversation_id: 'c-1',
  sender_type: 'customer',
  content_type: 'text',
  content_text: 'Any news?',
  status: 'delivered',
  created_at: '2026-12-18T09:00:00Z',
};

function render(message: Message) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dubai">
      <MessageBubble message={message} />
    </NextIntlClientProvider>
  );
}

describe('a message that came late', () => {
  it('says when it came, in UAE time', () => {
    expect(
      render({ ...BASE, received_late_at: '2026-12-22T11:46:10Z' })
    ).toContain('Came in late, on Dec 22, 15:46<');
  });

  it('says nothing on any other message', () => {
    expect(render(BASE)).not.toContain('Came in late');
    expect(render({ ...BASE, received_late_at: null })).not.toContain(
      'Came in late'
    );
  });
});
