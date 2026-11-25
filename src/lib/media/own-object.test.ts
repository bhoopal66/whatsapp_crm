import { describe, expect, it } from 'vitest';

import {
  browserMediaUrl,
  encodedObjectPath,
  parseOwnObjectPath,
  parseOwnObjectUrl,
} from './own-object';

const ACC = '11111111-2222-4333-8444-555555555555';
const BASE = 'https://crm.example/supabase/storage/v1/object/public';
const ok = (name = 'a.pdf') => `${BASE}/chat-media/account-${ACC}/${name}`;

describe('parseOwnObjectUrl', () => {
  it.each([
    ['https://crm.example', 'chat-media'],
    ['https://old-tunnel.trycloudflare.com/supabase', 'chat-media'],
    ['http://localhost:8000', 'flow-media'],
    ['https://abcdefgh.supabase.co', 'flow-media'],
  ])('reads our object whatever the origin: %s', (origin, bucket) => {
    expect(
      parseOwnObjectUrl(
        `${origin}/storage/v1/object/public/${bucket}/account-${ACC}/groups/1-a.pdf`
      )
    ).toEqual({
      bucket,
      path: `account-${ACC}/groups/1-a.pdf`,
      accountId: ACC,
    });
  });

  it('decodes the name once', () => {
    expect(parseOwnObjectUrl(ok('my%20file%23.pdf'))?.path).toBe(
      `account-${ACC}/my file#.pdf`
    );
  });

  it.each([
    ['nothing', ''],
    [
      'a relative path',
      `/storage/v1/object/public/chat-media/account-${ACC}/a`,
    ],
    ['another scheme', ok().replace('https:', 'ftp:')],
    ['a user in the authority', ok().replace('crm.', 'u:p@crm.')],
    ['another bucket', ok().replace('chat-media', 'case-files')],
    ['an avatar', ok().replace('chat-media', 'avatars')],
    ['a signed link', ok().replace('/public/', '/sign/')],
    ['no account folder', `${BASE}/chat-media/a.pdf`],
    ['a user folder', `${BASE}/flow-media/${ACC}/a.pdf`],
    ['an account that is not an id', `${BASE}/chat-media/account-x/a.pdf`],
    ['only the folder', `${BASE}/chat-media/account-${ACC}`],
    ['an empty name', `${BASE}/chat-media/account-${ACC}/`],
    ['an empty segment', ok('/a.pdf')],
    ['a parent segment', ok('../account-x/a.pdf')],
    ['a dot segment', ok('./a.pdf')],
    ['a parent in the prefix', ok().replace('/supabase', '/supabase/..')],
    ['an encoded slash', ok('..%2fa.pdf')],
    ['an encoded slash, upper case', ok('b%2Fa.pdf')],
    ['an encoded backslash', ok('..%5Ca.pdf')],
    ['a backslash', ok('..\\a.pdf')],
    ['an encoded dot', ok('%2e%2e/a.pdf')],
    ['a twice-encoded slash', ok('..%252fa.pdf')],
    ['a NUL', ok('a%00.pdf')],
    ['a control character', ok('a%0d%0a.pdf')],
    ['a bad escape', ok('a%zz.pdf')],
    ['a query', ok('a.pdf?download=x')],
    ['a version that is not a number', ok('a.pdf?v=1&token=x')],
    ['a fragment', ok('a.pdf#x')],
    [
      'the marker twice',
      `${BASE}/chat-media/account-${ACC}/storage/v1/object/public/chat-media/account-${ACC}/a`,
    ],
    ['the marker in a query', `https://x.example/?u=${ok()}`],
    ['a far too long URL', ok('a'.repeat(5000))],
  ])('refuses %s', (_why, url) => {
    expect(parseOwnObjectUrl(url)).toBeNull();
  });
});

describe('browserMediaUrl', () => {
  it('points at the media route, every segment encoded', () => {
    expect(browserMediaUrl(ok('my%20file%23.pdf'))).toBe(
      `/api/media/chat-media/account-${ACC}/my%20file%23.pdf`
    );
  });

  it("keeps a contact picture's version", () => {
    expect(browserMediaUrl(ok('avatar.jpg?v=1764000000000'))).toBe(
      `/api/media/chat-media/account-${ACC}/avatar.jpg?v=1764000000000`
    );
  });

  it('round-trips through the route', () => {
    const ref = parseOwnObjectUrl(ok('a%20b/c.ogg'))!;
    const shown = browserMediaUrl(ok('a%20b/c.ogg'));
    expect(parseOwnObjectPath(shown.slice('/api/media/'.length))).toEqual(ref);
    expect(encodedObjectPath(ref)).toBe(shown.slice('/api/media/'.length));
  });

  it.each([
    'https://lookaside.fbsbx.com/x',
    '/api/whatsapp/media/123',
    'blob:https://crm.example/1',
    ok('..%2fa.pdf'),
  ])('leaves %s alone', (url) => {
    expect(browserMediaUrl(url)).toBe(url);
  });

  it('leaves nothing as nothing', () => {
    expect(browserMediaUrl(null)).toBeNull();
    expect(browserMediaUrl(undefined)).toBeUndefined();
  });
});
