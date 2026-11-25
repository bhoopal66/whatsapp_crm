import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { staffAvatarUrl } from './staff-avatar';

describe('staffAvatarUrl', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://crm.example/supabase');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is the picture on our own Storage, whatever host the row names', () => {
    const own =
      'https://crm.example/supabase/storage/v1/object/public/avatars/u-1/avatar-17.png';
    expect(staffAvatarUrl(own)).toBe(own);
    expect(
      staffAvatarUrl(
        'https://evil.example/storage/v1/object/public/avatars/u-1/avatar-17.png?v=3'
      )
    ).toBe(own);
  });

  it.each([
    'https://evil.example/p.png',
    '/api/auth/sign-out',
    'https://crm.example/supabase/storage/v1/object/public/chat-media/a/b.png',
    'https://crm.example/supabase/storage/v1/object/public/avatars/../chat-media/a.png',
    'https://crm.example/supabase/storage/v1/object/public/avatars/a/b.png?x=1',
    'https://crm.example/supabase/storage/v1/object/public/avatars/a/b.png#x',
    'javascript:alert(1)//storage/v1/object/public/avatars/',
    '',
    null,
  ])('%j is nothing', (url) => {
    expect(staffAvatarUrl(url)).toBeNull();
  });
});
