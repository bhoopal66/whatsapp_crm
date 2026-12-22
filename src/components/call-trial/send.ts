import { appStatus } from '@/lib/http/app-status';

/** One request of the trial's page; `body` is null when it was not JSON.
 *  Null: the server was not reached. */
export async function send(
  url: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: unknown
): Promise<{
  ok: boolean;
  status: number;
  body: Record<string, unknown> | null;
} | null> {
  try {
    const res = await fetch(url, {
      method,
      cache: 'no-store',
      ...(body !== undefined && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    const json: unknown = await res.json().catch(() => null);
    return {
      ok: res.ok,
      status: appStatus(res),
      body:
        json && typeof json === 'object'
          ? (json as Record<string, unknown>)
          : null,
    };
  } catch {
    return null;
  }
}
