import { describe, expect, it, vi } from 'vitest';

import {
  COPILOT_SEND_TIMEOUT_MS,
  openCopilotStream,
  sendCopilotMessage,
} from './agent';

const cfg = {
  agentUrl: 'https://copilot.example.com',
  secret: 'z'.repeat(40),
  issuer: 'https://crm.example.com',
};
const who = { workspaceId: 'ws', userId: 'u', role: 'admin' as const };

describe('Copilot agent calls', () => {
  it('posts the message with a bearer token, new and follow-up', async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ ok: true, sessionId: 'wrun_9' })
    );
    expect(
      await sendCopilotMessage(cfg, who, null, 'hi', fetcher as typeof fetch)
    ).toEqual({ sessionId: 'wrun_9' });
    await sendCopilotMessage(
      cfg,
      who,
      'wrun_9',
      'more',
      fetcher as typeof fetch
    );
    const calls = fetcher.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe('https://copilot.example.com/eve/v1/session');
    expect(calls[1][0]).toBe(
      'https://copilot.example.com/eve/v1/session/wrun_9'
    );
    expect(JSON.parse(String(calls[0][1].body))).toEqual({ message: 'hi' });
    const auth = new Headers(calls[0][1].headers).get('authorization');
    expect(auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it('reports a refusal or an unreachable agent as a status', async () => {
    const refused = vi.fn(async () => new Response('no', { status: 401 }));
    expect(
      await sendCopilotMessage(cfg, who, null, 'hi', refused as typeof fetch)
    ).toEqual({ status: 401 });
    const down = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(
      await sendCopilotMessage(cfg, who, null, 'hi', down as typeof fetch)
    ).toEqual({ status: 502 });
  });

  it('times out a send that the agent never answers, with 504', async () => {
    const ctrl = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(ctrl.signal);
    try {
      let seen: AbortSignal | null | undefined;
      const hung = vi.fn(
        (_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            seen = init?.signal;
            init?.signal?.addEventListener('abort', () =>
              reject(init.signal?.reason)
            );
          })
      );
      const out = sendCopilotMessage(cfg, who, null, 'hi', hung as typeof fetch);
      expect(timeout).toHaveBeenCalledWith(COPILOT_SEND_TIMEOUT_MS);
      ctrl.abort(new DOMException('timed out', 'TimeoutError'));
      expect(await out).toEqual({ status: 504 });
      expect(seen).toBe(ctrl.signal);
    } finally {
      timeout.mockRestore();
    }
  });

  it('opens the stream from a line index', async () => {
    const fetcher = vi.fn(async () => new Response('{"$eve":"heartbeat"}\n'));
    const res = await openCopilotStream(
      cfg,
      who,
      'wrun_9',
      7,
      new AbortController().signal,
      fetcher as typeof fetch
    );
    expect(res).toBeInstanceOf(Response);
    const url = (fetcher.mock.calls as unknown as [URL][])[0][0];
    expect(String(url)).toBe(
      'https://copilot.example.com/eve/v1/session/wrun_9/stream?startIndex=7'
    );
  });
});
