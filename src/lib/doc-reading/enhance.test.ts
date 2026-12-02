import { describe, expect, it, vi } from 'vitest';

import {
  enhanceConfigFromEnv,
  enhanceImage,
  enhancedPath,
  isPng,
} from './enhance';

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]);
const IMG = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
const CONFIG = { url: 'http://sr.internal:8000', token: 'secret-token' };

const respond = (status: number, body: BodyInit | null, headers = {}) =>
  vi.fn<typeof fetch>(async () => new Response(body, { status, headers }));

describe('enhanceConfigFromEnv', () => {
  it('needs both a URL and a token, and an http(s) URL', () => {
    expect(enhanceConfigFromEnv({})).toBeNull();
    expect(enhanceConfigFromEnv({ IMAGE_SR_URL: 'http://x' })).toBeNull();
    expect(enhanceConfigFromEnv({ IMAGE_SR_TOKEN: 't' })).toBeNull();
    expect(
      enhanceConfigFromEnv({ IMAGE_SR_URL: 'file:///x', IMAGE_SR_TOKEN: 't' })
    ).toBeNull();
    expect(
      enhanceConfigFromEnv({
        IMAGE_SR_URL: ' http://sr:8000/ ',
        IMAGE_SR_TOKEN: ' t ',
      })
    ).toEqual({ url: 'http://sr:8000', token: 't' });
  });
});

describe('enhanceImage', () => {
  it('sends nothing when not configured', async () => {
    const f = respond(200, PNG);
    expect(
      await enhanceImage(
        IMG,
        { factor: 2, creativity: 1, mime: 'image/jpeg' },
        { config: null, fetch: f }
      )
    ).toEqual({ ok: false, reason: 'not_configured' });
    expect(f).not.toHaveBeenCalled();
  });

  it('posts the image with the bearer token, factor and creativity', async () => {
    const f = respond(200, PNG, { 'content-type': 'image/png' });
    const r = await enhanceImage(
      IMG,
      { factor: 4, creativity: 11, mime: 'image/jpeg' },
      { config: CONFIG, fetch: f }
    );
    expect(r).toEqual({ ok: true, png: PNG });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('http://sr.internal:8000/enhance?factor=4&creativity=8');
    expect((init!.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-token'
    );
    expect((init!.headers as Record<string, string>)['Content-Type']).toBe(
      'image/jpeg'
    );
    expect(init!.redirect).toBe('error');
  });

  it('refuses an answer that is not a PNG or is too large', async () => {
    expect(
      await enhanceImage(
        IMG,
        { factor: 2, creativity: 1, mime: null },
        { config: CONFIG, fetch: respond(200, 'not a png') }
      )
    ).toEqual({ ok: false, reason: 'bad_response' });
    expect(
      await enhanceImage(
        IMG,
        { factor: 2, creativity: 1, mime: null },
        {
          config: CONFIG,
          fetch: respond(200, PNG, { 'content-length': String(1e9) }),
        }
      )
    ).toEqual({ ok: false, reason: 'bad_response' });
  });

  it('maps statuses and transport failures to reasons', async () => {
    const run = (f: typeof fetch) =>
      enhanceImage(
        IMG,
        { factor: 2, creativity: 1, mime: null },
        { config: CONFIG, fetch: f }
      );
    expect(await run(respond(401, null))).toEqual({
      ok: false,
      reason: 'refused',
    });
    expect(await run(respond(503, null))).toEqual({
      ok: false,
      reason: 'busy',
    });
    expect(await run(respond(500, null))).toEqual({
      ok: false,
      reason: 'server_error',
    });
    expect(await run(respond(413, null))).toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(
      await run(
        vi.fn<typeof fetch>(async () => {
          throw Object.assign(new Error('t'), { name: 'TimeoutError' });
        })
      )
    ).toEqual({ ok: false, reason: 'timeout' });
    expect(
      await run(
        vi.fn<typeof fetch>(async () => {
          throw new TypeError('fetch failed');
        })
      )
    ).toEqual({ ok: false, reason: 'unreachable' });
  });

  it('refuses an empty or oversized image before sending', async () => {
    const f = respond(200, PNG);
    expect(
      await enhanceImage(
        new Uint8Array(),
        { factor: 2, creativity: 1, mime: null },
        { config: CONFIG, fetch: f }
      )
    ).toEqual({ ok: false, reason: 'too_large' });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('helpers', () => {
  it('recognises a PNG and names the enhanced path in the account folder', () => {
    expect(isPng(PNG)).toBe(true);
    expect(isPng(IMG)).toBe(false);
    expect(enhancedPath('a1', 'd1')).toBe('account-a1/doc-enhanced/d1.png');
  });
});
