import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sign: vi.fn() }));
vi.mock('@/lib/media/own-object-server', () => ({ signedObjectUrl: h.sign }));

import { outwardMediaUrl, withOutwardMedia } from './media-links';

const A = '11111111-1111-4111-8111-111111111111';
const own = `https://x.test/supabase/storage/v1/object/public/chat-media/account-${A}/inbound/a.pdf`;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.sign.mockReset();
  h.sign.mockImplementation(
    async (ref: { path: string }) => `signed:${ref.path}`
  );
});

describe('file links in API answers', () => {
  it('signs our own file for its own account, for a day', async () => {
    expect(await outwardMediaUrl(own, A)).toBe(
      `signed:account-${A}/inbound/a.pdf`
    );
    expect(h.sign).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: 'chat-media', accountId: A }),
      { accountId: A, ttlSeconds: 86_400 }
    );
  });

  it('leaves other links alone, and answers null when none can be made', async () => {
    expect(await outwardMediaUrl('https://elsewhere.test/a.png', A)).toBe(
      'https://elsewhere.test/a.png'
    );
    expect(await outwardMediaUrl(null, A)).toBeNull();
    // Not ours and not a public https address: never handed out.
    for (const inside of [
      'http://elsewhere.test/a.png',
      'https://127.0.0.1:2785/media/a.png',
      'https://10.0.0.5/a.png',
      'https://[::1]/a.png',
      'https://openwa/media/a.png',
      'https://storage.internal/a.png',
      'https://localhost/a.png',
      'file:///etc/passwd',
      'not a url',
    ]) {
      expect(await outwardMediaUrl(inside, A)).toBeNull();
    }
    expect(h.sign).not.toHaveBeenCalled();
    h.sign.mockRejectedValue(new Error('down'));
    expect(await outwardMediaUrl(own, A)).toBeNull();
  });

  it('keeps the order of a page', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: i,
      media_url: i % 3 === 0 ? own : i % 3 === 1 ? null : `https://e.test/${i}`,
    }));
    const out = await withOutwardMedia(rows, 'media_url', A);
    expect(out.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(out[0].media_url).toContain('signed:');
    expect(out[1].media_url).toBeNull();
    expect(out[2].media_url).toBe('https://e.test/2');
    expect(rows[0].media_url).toBe(own);
  });
});
