import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isGraphApiUrl,
  isMetaGraphId,
  metaFetch,
  META_API_BASE,
  sendMediaMessage,
} from './meta-api';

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
