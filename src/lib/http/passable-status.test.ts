import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type RequestListener,
  type Server,
} from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { APP_STATUS_HEADER, appStatus } from './app-status';
import { installPassableStatus, passableStatus } from './passable-status';

installPassableStatus();
// A second copy of the module (a dev reload) must not wrap it twice.
installPassableStatus();

let server: Server | null = null;
afterEach(() => server?.close());

/** One real request: what leaves the process is what is under test. */
async function ask(
  listener: RequestListener,
  path = '/api/whatsapp/send'
): Promise<{
  status: number;
  reason: string;
  headers: IncomingHttpHeaders;
  body: string;
}> {
  server = createServer(listener);
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (part) => (body += part));
      res.on('end', () =>
        resolve({
          status: res.statusCode!,
          reason: res.statusMessage!,
          headers: res.headers,
          body,
        })
      );
    })
      .on('error', reject)
      .end();
  });
}

const WORDS = JSON.stringify({ error: 'The number is not connected.' });

/** As Next answers a route handler: status and headers set, then a write. */
const answers =
  (status: number, type = 'application/json'): RequestListener =>
  (_req, res) => {
    res.statusCode = status;
    res.statusMessage = 'Bad Gateway';
    res.setHeader('content-type', type);
    res.end(WORDS);
  };

describe('installPassableStatus', () => {
  it.each([502, 504])('lets the words of a %d past Cloudflare', async (s) => {
    const got = await ask(answers(s));
    expect(got).toMatchObject({
      status: 503,
      reason: 'Service Unavailable',
      body: WORDS,
    });
    expect(got.headers[APP_STATUS_HEADER]).toBe(String(s));
  });

  it('does so for a status given to writeHead', async () => {
    const type = { 'content-type': 'application/json; charset=utf-8' };
    const plain = await ask((_req, res) => {
      res.setHeader('content-type', type['content-type']);
      res.writeHead(502, { 'x-other': 'kept' }).end(WORDS);
    });
    expect(plain).toMatchObject({ status: 503, body: WORDS });
    expect(plain.headers['x-other']).toBe('kept');
    server?.close();
    const named = await ask((_req, res) => {
      res.setHeader('content-type', type['content-type']);
      res.writeHead(504, 'Gateway Timeout', { 'x-other': 'kept' }).end(WORDS);
    });
    expect(named).toMatchObject({ status: 503, reason: 'Service Unavailable' });
    expect(named.headers['x-other']).toBe('kept');
    server?.close();
    const unnamed = await ask((_req, res) => {
      res.setHeader('content-type', type['content-type']);
      res.writeHead(502, undefined, { 'x-other': 'kept' }).end(WORDS);
    });
    expect(unnamed).toMatchObject({ status: 503, body: WORDS });
    expect(unnamed.headers['x-other']).toBe('kept');
  });

  it('leaves every other answer as it is', async () => {
    for (const status of [200, 409, 429, 500, 503]) {
      const got = await ask(answers(status));
      expect(got.status).toBe(status);
      expect(got.headers[APP_STATUS_HEADER]).toBeUndefined();
      server?.close();
    }
    // A page, not words of ours: Cloudflare's own says as much.
    expect((await ask(answers(502, 'text/html'))).status).toBe(502);
  });

  it("keeps the public API's published statuses", async () => {
    const got = await ask(answers(502), '/api/v1/messages');
    expect(got.status).toBe(502);
    expect(got.headers[APP_STATUS_HEADER]).toBeUndefined();
  });
});

describe('passableStatus', () => {
  it('reads any JSON type, and nothing else', () => {
    const of = (contentType: unknown) =>
      passableStatus({ status: 502, contentType, url: '/api/x' });
    expect(of('application/json')).toBe(503);
    expect(of('application/problem+json; charset=utf-8')).toBe(503);
    expect(of('application/jsonp')).toBe(502);
    expect(of('audio/mpeg')).toBe(502);
    expect(of(undefined)).toBe(502);
  });
});

describe('appStatus', () => {
  const res = (status: number, header?: string) =>
    ({
      status,
      headers: new Headers(header ? { [APP_STATUS_HEADER]: header } : {}),
    }) as Response;

  it('is the status the route answered with', () => {
    expect(appStatus(res(503, '502'))).toBe(502);
    expect(appStatus(res(503, '504'))).toBe(504);
    expect(appStatus(res(503))).toBe(503);
    expect(appStatus(res(200))).toBe(200);
  });

  it('believes nothing but the two it is written for', () => {
    expect(appStatus(res(503, '200'))).toBe(503);
    expect(appStatus(res(503, 'x'))).toBe(503);
  });

  // The screens that tell a 502 apart. With the 503 on the wire they would
  // offer no Retry, no other number and no reason.
  it.each([
    ['inbox/message-thread.tsx', 'const status = appStatus(res);'],
    ['contacts/contact-outreach.tsx', 'const status = appStatus(res);'],
    ['submission-groups/submission-group-page.tsx', 'status: appStatus(res),'],
    ['call-trial/send.ts', 'status: appStatus(res),'],
  ])('is what %s goes by', (path, line) => {
    expect(readFileSync(`src/components/${path}`, 'utf8')).toContain(line);
  });
});
