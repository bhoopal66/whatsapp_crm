import { ServerResponse } from 'node:http';

import { APP_STATUS_HEADER } from './app-status';

/**
 * Cloudflare, in front of the site, puts its own error page in place of
 * the body of every 502 and 504 we answer. The words in it never reached
 * the person: "this number is not on WhatsApp" showed as "HTTP 502", and
 * the Retry and "send from another number" that the body asks for never
 * showed. A 503 passes untouched.
 * (developers.cloudflare.com, "Error 502 or 504": from your origin web
 * server. Only an Enterprise plan can switch it off, and nginx cannot
 * change a status without losing the body.)
 *
 * So a JSON answer that would leave as 502 or 504 leaves as 503, with its
 * own status in `x-app-status` (`appStatus` reads it). Done where the
 * answer leaves, not in the hundred places that write one, so that no
 * route can forget it.
 *
 * Not the public API: its statuses are a published contract.
 */
export function passableStatus(answer: {
  status: number;
  contentType: unknown;
  url: string | undefined;
}): number {
  if (answer.status !== 502 && answer.status !== 504) return answer.status;
  const json = /^application\/([\w.-]+\+)?json\b/i.test(
    String(answer.contentType ?? '')
  );
  return json && !answer.url?.startsWith('/api/v1/') ? 503 : answer.status;
}

const INSTALLED = Symbol.for('wacrm.passableStatus');

/** Once per server process, from instrumentation.ts. */
export function installPassableStatus(): void {
  const proto = ServerResponse.prototype as ServerResponse & {
    [INSTALLED]?: true;
  };
  if (proto[INSTALLED]) return;
  proto[INSTALLED] = true;

  type WriteHead = (
    this: ServerResponse,
    status: number,
    ...rest: unknown[]
  ) => ServerResponse;
  const writeHead = proto.writeHead as WriteHead;
  const patched: WriteHead = function (status, ...rest) {
    const passable = passableStatus({
      status,
      contentType: this.getHeader('content-type'),
      url: this.req?.url,
    });
    if (passable === status) return writeHead.call(this, status, ...rest);
    this.setHeader(APP_STATUS_HEADER, String(status));
    // "Bad Gateway" belonged to the status it was written with.
    this.statusMessage = '';
    const [reason, headers] = rest;
    // As Node reads them: what is no text in the reason's place is headers.
    return writeHead.call(
      this,
      passable,
      headers ?? (typeof reason === 'string' ? undefined : reason)
    );
  };
  proto.writeHead = patched as ServerResponse['writeHead'];
}
