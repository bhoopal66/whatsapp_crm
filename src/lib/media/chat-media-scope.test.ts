import { describe, expect, it } from 'vitest';

import { chatMediaAccessFromEnv, isCustomerMedia } from './chat-media-scope';

const A = 'account-11111111-2222-4333-8444-555555555555';

describe('isCustomerMedia', () => {
  it('is a customer file in the four customer folders of chat-media', () => {
    for (const folder of ['inbound', 'staged', 'groups', 'avatars']) {
      expect(
        isCustomerMedia({ bucket: 'chat-media', path: `${A}/${folder}/x.jpg` })
      ).toBe(true);
    }
  });

  it('is staff content elsewhere, and in flow-media', () => {
    expect(
      isCustomerMedia({ bucket: 'chat-media', path: `${A}/1-header.jpg` })
    ).toBe(false);
    expect(
      isCustomerMedia({
        bucket: 'chat-media',
        path: `${A}/voice-library/e.ogg`,
      })
    ).toBe(false);
    expect(
      isCustomerMedia({ bucket: 'flow-media', path: `${A}/inbound/x.jpg` })
    ).toBe(false);
    // A top-level file named like a folder is still a top-level file.
    expect(
      isCustomerMedia({ bucket: 'chat-media', path: `${A}/inbound` })
    ).toBe(false);
  });
});

describe('CHAT_MEDIA_ACCESS', () => {
  it('checks per chat unless set to workspace', () => {
    expect(chatMediaAccessFromEnv(undefined)).toBe('chat');
    expect(chatMediaAccessFromEnv('')).toBe('chat');
    expect(chatMediaAccessFromEnv('off')).toBe('chat');
    expect(chatMediaAccessFromEnv(' Workspace ')).toBe('workspace');
  });
});
