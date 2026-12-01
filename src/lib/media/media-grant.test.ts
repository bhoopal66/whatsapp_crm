import { describe, expect, it } from 'vitest';

import {
  grantedChatMediaLink,
  MEDIA_GRANT_STEP_SECONDS,
  MEDIA_GRANT_TTL_SECONDS,
  mintMediaGrant,
  verifyMediaGrant,
  withGroupMediaGrant,
  withMediaGrant,
} from './media-grant';

const KEY = 'k'.repeat(64);
const NOW = Date.UTC(2026, 11, 1, 8, 0, 0);
const PATH = 'account-11111111-2222-4333-8444-555555555555/inbound/a.jpg';

describe('a media pass', () => {
  const token = mintMediaGrant('u-1', PATH, NOW, KEY)!;

  it('opens that object for that person until it expires', () => {
    expect(token).toMatch(/^\d+\.[A-Za-z0-9_-]{43}$/);
    expect(verifyMediaGrant(token, 'u-1', PATH, NOW, KEY)).toBe(true);
    const end = NOW + MEDIA_GRANT_TTL_SECONDS * 1000;
    expect(verifyMediaGrant(token, 'u-1', PATH, end - 1000, KEY)).toBe(true);
    expect(verifyMediaGrant(token, 'u-1', PATH, end, KEY)).toBe(false);
  });

  it('lasts a working day, so a tab left open keeps opening its files', () => {
    expect(MEDIA_GRANT_TTL_SECONDS).toBe(8 * 60 * 60);
    const later = NOW + 7 * 60 * 60 * 1000;
    expect(verifyMediaGrant(token, 'u-1', PATH, later, KEY)).toBe(true);
  });

  it('is the same link for every read within one step (a playing voice note is not restarted)', () => {
    const a = mintMediaGrant('u-1', PATH, NOW + 1_000, KEY);
    const b = mintMediaGrant('u-1', PATH, NOW + 5 * 60 * 1000, KEY);
    expect(a).toBe(b);
    const exp = Number(a!.split('.')[0]);
    // Rounded up: never shorter than a full pass.
    expect(exp * 1000).toBeGreaterThanOrEqual(
      NOW + 1_000 + MEDIA_GRANT_TTL_SECONDS * 1000
    );
    expect(exp % MEDIA_GRANT_STEP_SECONDS).toBe(0);
    expect(verifyMediaGrant(a, 'u-1', PATH, NOW + 1_000, KEY)).toBe(true);
  });

  it('opens nothing for anyone else, any other object, or under another key', () => {
    expect(verifyMediaGrant(token, 'u-2', PATH, NOW, KEY)).toBe(false);
    expect(verifyMediaGrant(token, 'u-1', `${PATH}x`, NOW, KEY)).toBe(false);
    expect(verifyMediaGrant(token, 'u-1', PATH, NOW, 'j'.repeat(64))).toBe(
      false
    );
  });

  it('refuses a tampered, malformed or too-long-lived pass', () => {
    const [exp, sig] = token.split('.');
    const later = `${Number(exp) + 60}.${sig}`;
    expect(verifyMediaGrant(later, 'u-1', PATH, NOW, KEY)).toBe(false);
    const flipped = `${exp}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
    expect(verifyMediaGrant(flipped, 'u-1', PATH, NOW, KEY)).toBe(false);
    for (const bad of [
      '',
      'x',
      `${exp}.`,
      `${exp}.${sig}.x`,
      null,
      undefined,
    ]) {
      expect(verifyMediaGrant(bad, 'u-1', PATH, NOW, KEY)).toBe(false);
    }
    // Minted for a day by a stolen key: longer than any pass we mint.
    const long = mintMediaGrant('u-1', PATH, NOW + 86_400_000, KEY)!;
    expect(verifyMediaGrant(long, 'u-1', PATH, NOW, KEY)).toBe(false);
  });

  it('is not minted or accepted without a usable key', () => {
    expect(mintMediaGrant('u-1', PATH, NOW, '')).toBeNull();
    expect(mintMediaGrant('u-1', PATH, NOW, 'short')).toBeNull();
    expect(verifyMediaGrant(token, 'u-1', PATH, NOW, 'short')).toBe(false);
  });
});

describe('grantedChatMediaLink', () => {
  const stored = `https://db.example/storage/v1/object/public/chat-media/${PATH}`;

  it('is the app route with a pass for the viewer', () => {
    const link = grantedChatMediaLink(stored, 'u-1', NOW)!;
    const [base, query] = link.url.split('?');
    expect(base).toBe(`/api/media/chat-media/${PATH}`);
    const g = new URLSearchParams(query).get('g');
    expect(verifyMediaGrant(g, 'u-1', PATH, NOW)).toBe(true);
    expect(link.expiresAt).toBe(
      new Date(NOW + MEDIA_GRANT_TTL_SECONDS * 1000).toISOString()
    );
  });

  it('keeps a contact picture version and adds the pass after it', () => {
    const pic = 'account-11111111-2222-4333-8444-555555555555/avatars/c.jpg';
    const link = grantedChatMediaLink(
      `https://db.example/storage/v1/object/public/chat-media/${pic}?v=7`,
      'u-1',
      NOW
    )!;
    expect(link.url).toMatch(
      new RegExp(`^/api/media/chat-media/${pic}\\?v=7&g=`)
    );
  });

  it('is null for anything but our chat-media', () => {
    expect(
      grantedChatMediaLink('https://cdn.example/a.jpg', 'u-1', NOW)
    ).toBeNull();
    expect(
      grantedChatMediaLink(
        'https://db.example/storage/v1/object/public/flow-media/account-11111111-2222-4333-8444-555555555555/a.jpg',
        'u-1',
        NOW
      )
    ).toBeNull();
    expect(grantedChatMediaLink(null, 'u-1', NOW)).toBeNull();
  });
});

describe('withMediaGrant', () => {
  it('adds a pass to an app link to a chat-media object', () => {
    const out = withMediaGrant(`/api/media/chat-media/${PATH}`, 'u-1', NOW);
    const [base, query] = out.split('?');
    expect(base).toBe(`/api/media/chat-media/${PATH}`);
    expect(
      verifyMediaGrant(new URLSearchParams(query).get('g'), 'u-1', PATH, NOW)
    ).toBe(true);
  });

  it('leaves every other link alone', () => {
    for (const link of [
      'https://cdn.example/a.jpg',
      '/api/media/flow-media/account-11111111-2222-4333-8444-555555555555/a.jpg',
      '/api/whatsapp/media/9',
    ]) {
      expect(withMediaGrant(link, 'u-1', NOW)).toBe(link);
    }
  });
});

describe('withGroupMediaGrant', () => {
  it("swaps a group message's own link for the app link with a pass", () => {
    const stored = `https://db.example/storage/v1/object/public/chat-media/${PATH}`;
    const out = withGroupMediaGrant(
      { link: stored, filename: 'a.jpg' },
      'u-1',
      NOW
    ) as { link: string; filename: string };
    expect(out.filename).toBe('a.jpg');
    const [base, query] = out.link.split('?');
    expect(base).toBe(`/api/media/chat-media/${PATH}`);
    expect(
      verifyMediaGrant(new URLSearchParams(query).get('g'), 'u-1', PATH, NOW)
    ).toBe(true);
  });

  it('leaves anything else as it is', () => {
    const gateway = { link: 'https://gate.example/1.jpg' };
    const card = { contacts: [{ name: 'A' }] };
    for (const media of [null, undefined, 'x', [1], gateway, card]) {
      expect(withGroupMediaGrant(media, 'u-1', NOW)).toBe(media);
    }
  });
});
