import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({
  token: 'tok' as string | null,
  account: null as unknown,
  error: null as unknown,
  // Migration 382's customer_media_visible, under the caller's own RLS.
  rpc: null as unknown as (...args: unknown[]) => Promise<unknown>,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: (...args: unknown[]) => session.rpc(...args),
    auth: {
      getSession: async () => ({
        data: {
          session: session.token ? { access_token: session.token } : null,
        },
      }),
    },
  }),
}));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    if (session.error) throw session.error;
    return session.account;
  },
}));

import { AuthUnavailableError } from '@/lib/auth/auth-unavailable';
import { clearChatMediaChecks } from '@/lib/media/chat-media-check';
import { mintMediaGrant } from '@/lib/media/media-grant';
import { clearMediaViewers } from '@/lib/media/media-viewer';

import nextConfig from '../../../../../next.config';
import { GET, HEAD } from './route';

const ACC = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const fetchMock = vi.fn();

function ask(path: string, headers: Record<string, string> = {}) {
  return new Request(`https://crm.example/api/media/${path}`, { headers });
}
const file = `chat-media/account-${ACC}/1-a.jpg`;
function answers(
  type: string,
  init: ResponseInit = {},
  body: string | null = 'bytes'
) {
  fetchMock.mockResolvedValue(
    new Response(body, {
      ...init,
      headers: { 'content-type': type, ...(init.headers as object) },
    })
  );
}

beforeEach(() => {
  clearMediaViewers();
  clearChatMediaChecks();
  session.rpc = vi.fn(async () => ({ data: true, error: null }));
  vi.stubEnv('CHAT_MEDIA_ACCESS', '');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('SUPABASE_INTERNAL_URL', 'http://internal:8000');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service');
  session.token = 'tok';
  session.error = null;
  session.account = { accountId: ACC, role: 'agent', userId: 'u-1' };
  answers('image/jpeg');
});

async function refused(path: string) {
  const res = await GET(ask(path));
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: 'Not found' });
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(fetchMock).not.toHaveBeenCalled();
}

describe('who may open a file', () => {
  it('staff of the workspace, read with the service role inside', async () => {
    const res = await GET(ask(file));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('bytes');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `http://internal:8000/storage/v1/object/authenticated/${file}`
    );
    expect(init.headers.Authorization).toBe('Bearer service');
  });

  it("not another workspace's file", () =>
    refused(`chat-media/account-${OTHER}/1-a.jpg`));

  it('not a bank guest', async () => {
    session.account = { accountId: ACC, role: 'bank_guest' };
    await refused(file);
  });

  it('not signed out', async () => {
    session.token = null;
    await refused(file);
  });

  it('not a deactivated person, or a token the auth service refuses', async () => {
    session.error = new Error('Your access has been deactivated');
    await refused(file);
  });

  it.each([
    `chat-media/account-${ACC}/..%2f..%2fcase-files/x`,
    `chat-media/account-${ACC}/%2e%2e%2faccount-${OTHER}/a.jpg`,
    `chat-media/account-${ACC}/..%5cx`,
    `case-files/account-${ACC}/x.pdf`,
    `call-recordings/account-${ACC}/x.mp3`,
    'chat-media',
    '',
  ])('not %s', (path) => refused(path));

  it('says so when the auth service does not answer', async () => {
    session.error = new AuthUnavailableError();
    expect((await GET(ask(file))).status).toBe(503);
  });

  it.each([
    [400, 404],
    [403, 404],
    [404, 404],
    [503, 503],
  ])('storage %i is %i, with none of its body', async (status, expected) => {
    answers('application/json', { status }, '{"error":"internal"}');
    const res = await GET(ask(file));
    expect(res.status).toBe(expected);
    expect(await res.text()).not.toContain('internal');
  });

  it('storage that cannot be reached is 503', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    expect((await GET(ask(file))).status).toBe(503);
  });
});

describe('what it answers', () => {
  it.each([
    ['image/jpeg', 'image/jpeg', 'inline'],
    ['audio/ogg; codecs=opus', 'audio/ogg', 'inline'],
    ['video/mp4', 'video/mp4', 'inline'],
    ['application/pdf', 'application/pdf', 'inline'],
    ['image/svg+xml', 'application/octet-stream', 'attachment'],
    ['text/html', 'application/octet-stream', 'attachment'],
    ['application/xhtml+xml', 'application/octet-stream', 'attachment'],
    ['text/xml', 'application/octet-stream', 'attachment'],
    ['application/javascript', 'application/octet-stream', 'attachment'],
    ['application/zip', expect.any(String), 'attachment'],
  ])('%s is %s, %s', async (stored, type, how) => {
    answers(stored);
    const { headers } = await GET(ask(file));
    expect(headers.get('content-type')).toEqual(type);
    expect(headers.get('content-disposition')).toMatch(new RegExp(`^${how};`));
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(headers.get('cache-control')).toBe('private, max-age=3600');
    const csp = headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain('script-src');
    expect(csp.includes('sandbox')).toBe(stored !== 'application/pdf');
  });

  it('downloads under a name that cannot break the header', async () => {
    const res = await GET(
      ask(`${file}?download=${encodeURIComponent('تقرير "x"\r\n../a.pdf')}`)
    );
    const value = res.headers.get('content-disposition')!;
    expect(value).toMatch(
      /^attachment; filename="[^"\r\n/]*"; filename\*=UTF-8''[\w%.~-]+$/
    );
    expect(decodeURIComponent(value.split("''")[1])).toContain('تقرير');
  });

  it('never draws a picture that claims a billion pixels', async () => {
    const png = (w: number, h: number) => {
      const b = new Uint8Array(64);
      const v = new DataView(b.buffer);
      b.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10], 0);
      b.set([0x49, 0x48, 0x44, 0x52], 12);
      v.setUint32(16, w);
      v.setUint32(20, h);
      return b;
    };
    const drawn = (bytes: Uint8Array, dest: string) => {
      fetchMock.mockResolvedValue(
        new Response(bytes as BodyInit, {
          headers: { 'content-type': 'image/png' },
        })
      );
      return GET(ask(file, { 'sec-fetch-dest': dest }));
    };
    const bomb = await drawn(png(40_000, 30_000), 'image');
    expect(bomb.status).toBe(413);
    expect(bomb.headers.get('cache-control')).toBe('no-store');
    // Opened or downloaded by hand it is a file like any other.
    expect((await drawn(png(40_000, 30_000), 'document')).status).toBe(200);
    const photo = await drawn(png(4000, 3000), 'image');
    expect(photo.status).toBe(200);
    expect((await photo.arrayBuffer()).byteLength).toBe(64);
  });

  it('passes a range through', async () => {
    answers(
      'audio/ogg',
      {
        status: 206,
        headers: {
          'content-range': 'bytes 0-1/10',
          'content-length': '2',
          'accept-ranges': 'bytes',
          etag: '"e"',
        },
      },
      'by'
    );
    const res = await GET(ask(file, { range: 'bytes=0-1', cookie: 'secret' }));
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-1/10');
    expect(res.headers.get('content-length')).toBe('2');
    expect(res.headers.get('etag')).toBe('"e"');
    const sent = fetchMock.mock.calls[0][1].headers;
    expect(sent.range).toBe('bytes=0-1');
    expect(sent.cookie).toBeUndefined();
  });

  it('answers a revalidation and a bad range without a body', async () => {
    answers('image/jpeg', { status: 304, headers: { etag: '"e"' } }, null);
    const same = await GET(ask(file, { 'if-none-match': '"e"' }));
    expect(same.status).toBe(304);
    expect(fetchMock.mock.calls[0][1].headers['if-none-match']).toBe('"e"');
    answers('application/json', { status: 416 }, '{"error":"InvalidRange"}');
    const bad = await GET(ask(file, { range: 'bytes=99-' }));
    expect(bad.status).toBe(416);
    expect(await bad.text()).toBe('');
  });

  it('HEAD asks HEAD', async () => {
    answers('image/jpeg', { headers: { 'content-length': '5' } }, null);
    const res = await HEAD(ask(file));
    expect(res.headers.get('content-length')).toBe('5');
    expect(fetchMock.mock.calls[0][1].method).toBe('HEAD');
  });
});

describe('next.config', () => {
  it("sets no header of its own over this route's", async () => {
    const { pathToRegexp } = (await import(
      'next/dist/compiled/path-to-regexp' as string
    )) as { pathToRegexp: (s: string) => RegExp };
    const { headers } = nextConfig as unknown as {
      headers(): Promise<
        { source: string; headers: { key: string; value: string }[] }[]
      >;
    };
    const rules = await headers();
    const keysFor = (path: string) =>
      rules
        .filter((r) => pathToRegexp(r.source).test(path))
        .flatMap((r) => r.headers.map((h) => h.key));
    for (const key of [
      'Cache-Control',
      'X-Frame-Options',
      'Content-Security-Policy',
    ]) {
      expect(keysFor(`/api/media/${file}`)).not.toContain(key);
    }
    expect(keysFor('/icon.png')).toContain('Content-Security-Policy');
    expect(keysFor('/a/b/icon.png')).toContain('Content-Security-Policy');
    expect(keysFor('/api/contacts')).toContain('Cache-Control');
    expect(keysFor('/inbox')).toContain('X-Frame-Options');
  });
});

describe('a customer file opens per chat (migration 382)', () => {
  const inbound = `account-${ACC}/inbound/wamid-1.jpg`;
  const asked = () =>
    (session.rpc as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1]);

  it('asks whether the caller can see something that uses it', async () => {
    const res = await GET(ask(`chat-media/${inbound}`));
    expect(res.status).toBe(200);
    expect(session.rpc).toHaveBeenCalledWith('customer_media_visible', {
      p_path: inbound,
    });
  });

  it('refuses it, as the same 404, when they cannot', async () => {
    session.rpc = vi.fn(async () => ({ data: false, error: null }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await refused(`chat-media/${inbound}`);
    // The folder only, never the customer's file name.
    expect(warn.mock.calls[0][0]).toBe(
      '[media] per-chat check refused a inbound/ file'
    );
    warn.mockRestore();
  });

  it('refuses it when the question fails, and logs the code alone', async () => {
    session.rpc = vi.fn(async () => ({
      data: null,
      error: { code: '57014', message: `canceling ${inbound}` },
    }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await refused(`chat-media/${inbound}`);
    expect(err.mock.calls).toEqual([['[media] per-chat check failed: 57014']]);
    err.mockRestore();
  });

  it('keeps the workspace rule while the database has no 382', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const code of ['PGRST202', '42883']) {
      clearChatMediaChecks();
      session.rpc = vi.fn(async () => ({
        data: null,
        error: { code, message: 'no such function' },
      }));
      expect((await GET(ask(`chat-media/${inbound}`))).status).toBe(200);
    }
    expect(err.mock.calls).toEqual([
      ['[media] per-chat check failed: PGRST202'],
      ['[media] per-chat check failed: 42883'],
    ]);
    err.mockRestore();
    // Never another workspace's file, function or not.
    fetchMock.mockClear();
    await refused(`chat-media/account-${OTHER}/inbound/x.jpg`);
  });

  it('checks every customer folder, and asks once per burst', async () => {
    for (const folder of ['inbound', 'staged', 'groups', 'avatars']) {
      await GET(ask(`chat-media/account-${ACC}/${folder}/x.jpg`));
    }
    await GET(ask(`chat-media/account-${ACC}/inbound/x.jpg`));
    expect(asked()).toEqual(
      ['inbound', 'staged', 'groups', 'avatars'].map((f) => ({
        p_path: `account-${ACC}/${f}/x.jpg`,
      }))
    );
  });

  it('leaves staff content and flow media to the workspace', async () => {
    session.rpc = vi.fn(async () => ({ data: false, error: null }));
    expect((await GET(ask(file))).status).toBe(200);
    expect(
      (await GET(ask(`chat-media/account-${ACC}/voice-library/e.ogg`))).status
    ).toBe(200);
    expect(
      (await GET(ask(`flow-media/account-${ACC}/inbound/x.jpg`))).status
    ).toBe(200);
    expect(session.rpc).not.toHaveBeenCalled();
  });

  it('takes a pass minted for this person and file instead', async () => {
    session.rpc = vi.fn(async () => ({ data: false, error: null }));
    const g = mintMediaGrant('u-1', inbound)!;
    expect((await GET(ask(`chat-media/${inbound}?g=${g}`))).status).toBe(200);
    expect(session.rpc).not.toHaveBeenCalled();
  });

  it('does not take a pass minted for someone else or another file', async () => {
    session.rpc = vi.fn(async () => ({ data: false, error: null }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const theirs = mintMediaGrant('u-2', inbound)!;
    await refused(`chat-media/${inbound}?g=${theirs}`);
    const other = mintMediaGrant('u-1', `account-${ACC}/inbound/other.jpg`)!;
    await refused(`chat-media/${inbound}?g=${other}`);
  });

  it('never admits another workspace, pass or not', async () => {
    const theirs = `account-${OTHER}/inbound/x.jpg`;
    await refused(`chat-media/${theirs}?g=${mintMediaGrant('u-1', theirs)}`);
  });

  it('goes back to workspace staff under CHAT_MEDIA_ACCESS=workspace', async () => {
    vi.stubEnv('CHAT_MEDIA_ACCESS', 'workspace');
    session.rpc = vi.fn(async () => ({ data: false, error: null }));
    expect((await GET(ask(`chat-media/${inbound}`))).status).toBe(200);
    expect(session.rpc).not.toHaveBeenCalled();
  });
});
