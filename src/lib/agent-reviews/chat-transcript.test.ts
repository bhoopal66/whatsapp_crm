import { describe, expect, it } from 'vitest';

import { chatTranscript } from './chat-transcript';

describe('chatTranscript', () => {
  it('names each side and counts the agent under review', () => {
    const out = chatTranscript(
      [
        { sender_type: 'customer', sender_id: null, content_text: 'Hi, fees?' },
        {
          sender_type: 'agent',
          sender_id: 'new',
          content_text: 'Hello!  Sure.',
        },
        {
          sender_type: 'agent',
          sender_id: 'other',
          content_text: 'Adding info',
        },
        { sender_type: 'bot', sender_id: null, content_text: 'Menu' },
        { sender_type: 'agent', sender_id: 'new', content_text: '' },
        {
          sender_type: 'agent',
          sender_id: 'new',
          content_text: 'not sent',
          status: 'failed',
        },
      ],
      'new'
    );
    expect(out.text).toBe(
      'Customer: Hi, fees?\nAgent: Hello! Sure.\nColleague: Adding info\nBot: Menu'
    );
    expect(out.agentMessages).toBe(1);
    expect(out.messages).toBe(4);
  });
});
