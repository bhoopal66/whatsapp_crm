import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isGraphApiUrl,
  isMetaGraphId,
  listWabaPhoneNumbers,
  lookupPhoneNumber,
  metaFetch,
  META_API_BASE,
  sendMediaMessage,
  subscribeWabaToApp,
} from './meta-api';
import { listGroups } from './meta-groups';

afterEach(() => vi.unstubAllGlobals());

describe('the Graph API guard (code scanning #1)', () => {
  it('knows Meta ids are digits', () => {
    expect(isMetaGraphId('713442518525749')).toBe(true);
    for (const bad of ['', '../me', '12a', '1/2', ' 12', 12, null]) {
      expect(isMetaGraphId(bad)).toBe(false);
    }
  });

  it('accepts Graph URLs, Graph paging links included', () => {
    expect(isGraphApiUrl(`${META_API_BASE}/123/messages`)).toBe(true);
    expect(
      isGraphApiUrl(
        `${META_API_BASE}/123/message_templates?after=QVFI&limit=100`
      )
    ).toBe(true);
  });

  it('refuses another host, plain http, credentials and dot segments', () => {
    for (const url of [
      'https://graph.facebook.com.evil.example/v21.0/1',
      'https://evil.example/graph.facebook.com/1',
      'http://graph.facebook.com/v21.0/1',
      'https://user:pw@graph.facebook.com/v21.0/1',
      `${META_API_BASE}/../me/accounts`,
      `${META_API_BASE}/%2e%2e/me`,
      `${META_API_BASE}/1%2F..%2Fme`,
      'not a url',
    ]) {
      expect(isGraphApiUrl(url)).toBe(false);
    }
  });

  it('metaFetch sends nothing outside the Graph API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      metaFetch(`${META_API_BASE}/../me/accounts`)
    ).rejects.toMatchObject({
      status: 400,
    });
    await expect(metaFetch('https://evil.example/x')).rejects.toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('an id is one path segment (code scanning #1)', () => {
  const ok = () =>
    new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const base = new URL(META_API_BASE).pathname;

  it('an id with a path of its own sends nothing', async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchMock);
    // No dot segment, so only the encoding stands between this id and
    // another endpoint under the same object.
    const id = '123/accounts';
    await expect(
      subscribeWabaToApp({ wabaId: id, accessToken: 't' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      listWabaPhoneNumbers({ wabaId: id, accessToken: 't' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      lookupPhoneNumber({ phoneNumberId: id, accessToken: 't' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      listGroups({ phoneNumberId: id, accessToken: 't' })
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an id with a query or a fragment stays one segment', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        return ok();
      })
    );
    for (const id of ['123?fields=name&x=', '123#']) {
      calls.length = 0;
      await subscribeWabaToApp({ wabaId: id, accessToken: 't' });
      await listWabaPhoneNumbers({ wabaId: id, accessToken: 't' });
      expect(calls).toHaveLength(2);
      const [subscribe, list] = calls.map((u) => new URL(u));
      const segment = encodeURIComponent(id);
      expect(subscribe.pathname).toBe(`${base}/${segment}/subscribed_apps`);
      expect(subscribe.search).toBe('');
      expect(subscribe.hash).toBe('');
      expect(list.pathname).toBe(`${base}/${segment}/phone_numbers`);
      // The function's own query, nothing of the id's.
      expect(list.search).toBe(
        '?fields=id,display_phone_number,verified_name&limit=100'
      );
      expect(list.hash).toBe('');
    }
  });

  it('a real id is unchanged', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        return ok();
      })
    );
    await subscribeWabaToApp({ wabaId: '713442518525749', accessToken: 't' });
    expect(calls).toEqual([`${META_API_BASE}/713442518525749/subscribed_apps`]);
  });

  it('no Graph path is built from an id that is not encoded', () => {
    const pathId = /\$\{META_API_BASE\}\/\$\{([^}]+)\}/g;
    const raw: string[] = [];
    let count = 0;
    for (const file of ['meta-api.ts', 'meta-groups.ts']) {
      const src = readFileSync(
        join(process.cwd(), 'src/lib/whatsapp', file),
        'utf8'
      );
      for (const m of src.matchAll(pathId)) {
        count++;
        if (!m[1].startsWith('encodeURIComponent('))
          raw.push(`${file}: ${m[1]}`);
      }
    }
    // Meta's own upload-session id is the one exception (see its comment).
    expect(raw).toEqual(['meta-api.ts: startData.id']);
    // The pattern still finds the URLs: a rewrite that hides them from it
    // must not pass as "nothing unencoded".
    expect(count).toBeGreaterThanOrEqual(23);
  });
});

describe('sendMediaMessage kind (code scanning #17)', () => {
  it('refuses a kind that is not one of the four, before any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      sendMediaMessage({
        phoneNumberId: '1',
        accessToken: 't',
        to: '971500000000',
        kind: '__proto__' as never,
        link: 'https://x.example/a.jpg',
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
