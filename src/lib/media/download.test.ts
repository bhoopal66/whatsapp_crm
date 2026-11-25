import { afterEach, describe, expect, it, vi } from 'vitest';

import { downloadMediaMessage, downloadUrlAs } from './download';
import type { Message } from '@/types';

const PATH =
  'chat-media/account-0a1b2c3d-0000-4000-8000-000000000001/1700000000000-a.pdf';
const OWN = `https://x.supabase.co/storage/v1/object/public/${PATH}`;

/** An anchor, and what was clicked. */
function page() {
  const clicked: { href: string; download?: string; target?: string }[] = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const a = {
        href: '',
        style: {},
        click: () =>
          clicked.push({ href: a.href, ...pick(a as Record<string, unknown>) }),
        remove: () => undefined,
      };
      return a;
    },
    body: { appendChild: () => undefined },
  });
  return clicked;
}
const pick = (a: Record<string, unknown>) => ({
  ...(a.download ? { download: String(a.download) } : {}),
  ...(a.target ? { target: String(a.target) } : {}),
});
const message = {
  content_type: 'document',
  media_url: OWN,
  created_at: '2026-11-25T08:00:00Z',
} as Message;

afterEach(() => vi.unstubAllGlobals());

describe('downloading one of our own stored files', () => {
  it('fetches the signed-in route and keeps the stored file name', async () => {
    const clicked = page();
    const fetched = vi.fn(async () => new Response('x'));
    vi.stubGlobal('fetch', fetched);
    await downloadMediaMessage(message);
    expect(fetched).toHaveBeenCalledWith(`/api/media/${PATH}`);
    expect(clicked).toEqual([
      { href: expect.stringMatching(/^blob:/), download: 'a.pdf' },
    ]);
  });

  it('opens the signed-in route when the fetch never completed', async () => {
    const clicked = page();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('offline');
      })
    );
    await downloadUrlAs(OWN, 'a.pdf');
    expect(clicked).toEqual([{ href: `/api/media/${PATH}`, target: '_blank' }]);
  });
});
