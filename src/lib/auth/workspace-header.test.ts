import { describe, expect, it, vi } from 'vitest';

import {
  carriesWorkspace,
  fetchWithWorkspace,
  WORKSPACE_HEADER,
} from './workspace-header';

const ORIGIN = 'https://crm.example';
const A = '11111111-1111-4111-8111-111111111111';

describe('carriesWorkspace', () => {
  it.each([
    ['/api/ai/config', 'DELETE', true],
    ['/api/whatsapp/config', 'post', true],
    [`${ORIGIN}/api/tasks`, 'PATCH', true],
    ['/api/tasks', 'GET', false],
    ['/api/workspaces/switch', 'POST', false],
    ['/api/workspaces', 'POST', true],
    ['/api/auth/login', 'POST', false],
    ['/api/push/unsubscribe', 'POST', false],
    ['/supabase/rest/v1/tasks', 'POST', false],
    ['https://evil.example/api/tasks', 'POST', false],
    ['//evil.example/api/tasks', 'POST', false],
  ])('%s %s', (url, method, yes) => {
    expect(carriesWorkspace(url, method, ORIGIN)).toBe(yes);
  });
});

describe('fetchWithWorkspace', () => {
  const run = async (
    input: RequestInfo | URL,
    init?: RequestInit,
    id: string | null = A
  ) => {
    const original = vi.fn<
      (i: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => new Response());
    await fetchWithWorkspace(original as never, () => id, ORIGIN)(input, init);
    return original.mock.calls[0];
  };
  const sent = (call: unknown[]) =>
    new Headers((call[1] as RequestInit | undefined)?.headers).get(
      WORKSPACE_HEADER
    );

  it('adds the shown workspace to a change and keeps what it carried', async () => {
    const call = await run('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      keepalive: true,
    });
    expect(sent(call)).toBe(A);
    const init = call[1] as RequestInit;
    expect(new Headers(init.headers).get('content-type')).toBe(
      'application/json'
    );
    expect(init).toMatchObject({ method: 'POST', body: '{}', keepalive: true });
  });

  it('leaves reads, other origins and an unknown workspace alone', async () => {
    expect(sent(await run('/api/tasks'))).toBeNull();
    expect(
      sent(await run('https://x.example/api/tasks', { method: 'POST' }))
    ).toBeNull();
    expect(sent(await run('/api/tasks', { method: 'POST' }, null))).toBeNull();
  });

  it('takes the method and headers of a Request', async () => {
    const call = await run(
      new Request(`${ORIGIN}/api/tasks`, {
        method: 'DELETE',
        headers: { 'x-a': '1' },
      })
    );
    expect(sent(call)).toBe(A);
    expect(new Headers((call[1] as RequestInit).headers).get('x-a')).toBe('1');
  });
});

describe('an answer that the workspace changed', () => {
  const ask = async (status: number, body: string) => {
    const changed = vi.fn();
    const res = await fetchWithWorkspace(
      (async () => new Response(body, { status })) as never,
      () => A,
      ORIGIN,
      changed
    )('/api/tasks', { method: 'POST' });
    const read = await res.text();
    await new Promise((r) => setTimeout(r, 0));
    return { changed, read };
  };

  it('is told once, and the caller still reads it', async () => {
    const body = JSON.stringify({ error: 'x', code: 'workspace_changed' });
    const { changed, read } = await ask(412, body);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(read).toBe(body);
  });

  it('is nothing else', async () => {
    expect((await ask(412, '{"code":"other"}')).changed).not.toBeCalled();
    expect((await ask(412, 'not json')).changed).not.toBeCalled();
    expect(
      (await ask(409, '{"code":"workspace_changed"}')).changed
    ).not.toBeCalled();
  });
});
