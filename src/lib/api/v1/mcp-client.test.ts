// The MCP server is its own package and the root scripts never test it;
// its HTTP client imports nothing from there at run time.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TaamulClient } from '../../../../mcp-server/src/client';

const client = new TaamulClient({ baseUrl: 'http://crm', apiKey: 'k' });
const fetchMock = vi.fn();
const answer = (body: string | null, init?: ResponseInit) =>
  fetchMock.mockResolvedValue(new Response(body, init));
const timeout = () => new DOMException('timed out', 'TimeoutError');
const send = () => client.sendMessage({}).catch((e: unknown) => e);
const get = () => client.me().catch((e: unknown) => e);

vi.stubGlobal('fetch', fetchMock);
afterEach(() => fetchMock.mockReset());

describe('the MCP client', () => {
  it('gives up after 30 seconds', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    answer('{"data":1}');
    expect(await client.me()).toEqual({ data: 1, meta: undefined });
    expect(spy).toHaveBeenCalledWith(30_000);
    expect(fetchMock.mock.calls[0][1].signal).toBe(spy.mock.results[0].value);
  });

  it('sends each message with an Idempotency-Key of its own', async () => {
    fetchMock.mockImplementation(async () => new Response('{"data":1}'));
    await send();
    await send();
    await get();
    const keys = fetchMock.mock.calls.map(
      ([, init]) => init.headers['Idempotency-Key']
    );
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBeUndefined();
  });

  it('keeps the key of a broadcast until it is answered', async () => {
    const body = { template_name: 'promo', recipients: [{ to: '+97150' }] };
    const broadcast = (b: unknown = body) =>
      client.sendBroadcast(b).catch((e: unknown) => e);
    fetchMock.mockRejectedValueOnce(timeout());
    fetchMock.mockImplementation(async () => new Response('{"data":1}'));
    await broadcast();
    await broadcast({ ...body, template_name: 'other' });
    expect(await broadcast({ ...body })).toMatchObject({ data: 1 });
    await broadcast();
    const keys = fetchMock.mock.calls.map(
      ([, init]) => init.headers['Idempotency-Key']
    );
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[2]).toBe(keys[0]);
    expect(new Set(keys).size).toBe(3);
  });

  it('says a write that timed out may have gone through', async () => {
    fetchMock.mockRejectedValue(timeout());
    expect(await send()).toMatchObject({
      name: 'TaamulApiError',
      code: 'timeout',
      message: expect.stringContaining('may have gone through'),
    });
    expect(((await get()) as Error).message).not.toContain('gone through');
  });

  it('covers a timeout while the body is read', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 201,
      text: () => Promise.reject(timeout()),
    });
    expect(await send()).toMatchObject({ code: 'timeout' });
  });

  it.each(['<html>', '{}', 'null', ''])(
    'never takes a 2xx with the body %j for an answer',
    async (body) => {
      answer(body, { status: 200 });
      expect(await send()).toMatchObject({
        name: 'TaamulApiError',
        status: 200,
        code: 'bad_response',
        message: expect.stringContaining('may have gone through'),
      });
    }
  );

  const dropped = (code?: string) =>
    Object.assign(new TypeError('fetch failed'), { cause: { code } });

  it.each(['ECONNRESET', 'UND_ERR_SOCKET', undefined])(
    'says a write whose connection dropped (%s) may have gone through',
    async (code) => {
      fetchMock.mockRejectedValue(dropped(code));
      expect(await send()).toMatchObject({
        name: 'TaamulApiError',
        code: 'network_error',
        message: expect.stringContaining('may have gone through'),
      });
      expect(((await get()) as Error).message).not.toContain('gone through');
    }
  );

  it.each(['ECONNREFUSED', 'ENOTFOUND'])(
    'a write that never connected (%s) did not go through',
    async (code) => {
      fetchMock.mockRejectedValue(dropped(code));
      expect(await send()).toMatchObject({
        code: 'network_error',
        message: 'Could not reach Taamul Connect at http://crm: fetch failed',
      });
    }
  );

  it.each([
    [502, '<html>Bad gateway</html>'],
    [504, '<html>Timed out</html>'],
    [502, ''],
  ])(
    'says a write a proxy answered %i %j may have gone through',
    async (status, body) => {
      const reply = () =>
        fetchMock.mockResolvedValue(new Response(body, { status }));
      reply();
      const message = expect.stringContaining('may have gone through');
      expect(await send()).toMatchObject({ status, code: 'internal', message });
      reply();
      expect(await get()).toMatchObject({
        status,
        message: `The server answered ${status} without a JSON body`,
      });
    }
  );

  it.each([
    [500, '{"error":{"code":"internal","message":"Failed"}}', 'Failed'],
    [413, '<html>Too large</html>', 'The server answered 413 without a JSON body'],
  ])(
    'a write refused with %i %s is just that',
    async (status, body, message) => {
      answer(body, { status });
      expect(await send()).toMatchObject({ status, message });
    }
  );

  it.each([429, 503])('passes on Retry-After for a %i', async (status) => {
    answer('{"error":{"code":"x","message":"Wait"}}', {
      status,
      headers: { 'Retry-After': '5' },
    });
    expect(await send()).toMatchObject({
      status,
      message: 'Wait (retry after 5s)',
    });
  });

  it('reads the roster with only the filters given', async () => {
    answer('{"data":[]}');
    await client.listMembers({ role: 'team_leader' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://crm/api/v1/members?role=team_leader');
    expect(init.method).toBe('GET');
  });

  it('lists cases with booleans as text and only the filters given', async () => {
    answer('{"data":[],"meta":{"next_cursor":null}}');
    await client.listCases({ stage: 'Approved', include_closed: false });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      'http://crm/api/v1/cases?stage=Approved&include_closed=false'
    );
    expect(init.method).toBe('GET');
  });

  describe('path segments', () => {
    const calls: [string, () => Promise<unknown>][] = [
      ['getContact', () => client.getContact('..')],
      ['updateContact', () => client.updateContact('.', {})],
      ['getConversation', () => client.getConversation('')],
      ['listConversationMessages', () => client.listConversationMessages('..', {})],
      ['recordOptOut', () => client.recordOptOut('..')],
      ['getDeal', () => client.getDeal('.')],
      ['getCall', () => client.getCall('..')],
      ['getCase', () => client.getCase('.')],
      ['getTask', () => client.getTask('')],
      ['getBroadcast', () => client.getBroadcast('..')],
    ];

    it.each(calls)('%s refuses ., .. and an empty id before any request', async (_name, call) => {
      expect(await (async () => call())().catch((e: unknown) => e)).toMatchObject({
        name: 'TaamulApiError',
        code: 'invalid_argument',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(['.', '..', ''])('refuses %j for a message list', async (id) => {
      await expect(async () => client.listConversationMessages(id, {})).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends an id with / or ? as one encoded segment', async () => {
      answer('{"data":1}');
      await client.getContact('a/b');
      answer('{"data":1}');
      await client.listConversationMessages('a?b', {});
      expect(String(fetchMock.mock.calls[0][0])).toBe('http://crm/api/v1/contacts/a%2Fb');
      expect(String(fetchMock.mock.calls[1][0])).toBe(
        'http://crm/api/v1/conversations/a%3Fb/messages'
      );
    });
  });

  it('puts none of a proxy error page into the error', async () => {
    answer('<html>secret internal host 10.0.0.7</html>', { status: 502 });
    const error = (await get()) as Error;
    expect(error.message).toContain('502');
    expect(error.message).not.toContain('secret');
    expect(error.message).not.toContain('<html>');
    answer('<html>secret</html>', { status: 502 });
    expect(((await send()) as Error).message).not.toContain('secret');
  });

  describe('the size of an answer', () => {
    const CAP = 5 * 1024 * 1024;

    it('refuses early on a larger Content-Length', async () => {
      answer('{"data":1}', { headers: { 'Content-Length': String(CAP + 1) } });
      expect(await get()).toMatchObject({
        name: 'TaamulApiError',
        message: expect.stringContaining('response too large'),
      });
    });

    it('stops reading a stream past the cap', async () => {
      let pulled = 0;
      let cancelled = false;
      const chunk = new Uint8Array(1024 * 1024);
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      fetchMock.mockResolvedValue(new Response(body));
      expect(await get()).toMatchObject({
        message: expect.stringContaining('response too large'),
      });
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThan(10);
    });

    it('reads an answer under the cap', async () => {
      answer('{"data":"' + 'x'.repeat(1024) + '"}');
      expect(await client.me()).toMatchObject({ data: 'x'.repeat(1024) });
    });
  });
});
