import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MirrorNotSavedError,
  saveMirrorInboundMedia,
} from './mirror-media-setting';

function answer(status: number) {
  const fetchMock = vi.fn<
    (url: string, init?: RequestInit) => Promise<Response>
  >(async () => new Response('{}', { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('saveMirrorInboundMedia', () => {
  it('saves through the server', async () => {
    const fetchMock = answer(200);
    await saveMirrorInboundMedia('c1', true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/whatsapp/channels/c1');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({
      mirror_inbound_media: true,
    });
  });

  it('says when the number or the right to change it went', async () => {
    for (const status of [403, 404]) {
      answer(status);
      await expect(saveMirrorInboundMedia('c1', true)).rejects.toBeInstanceOf(
        MirrorNotSavedError
      );
    }
  });

  it('throws any other failure', async () => {
    answer(500);
    const err = await saveMirrorInboundMedia('c1', false).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(MirrorNotSavedError);
  });
});
