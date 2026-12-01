/**
 * GET / HEAD /api/media/<bucket>/account-<id>/… : one of our own Storage
 * objects (`chat-media`, `flow-media`), for signed-in staff whose ACTIVE
 * workspace is the one the path names. That is the buckets' own read
 * policy (083), which a bank guest is not part of: team chat and deal
 * rooms keep their files in buckets of their own. Streamed, never
 * buffered; Range and revalidation are Storage's answers.
 *
 * A customer's file (chat-media inbound/, staged/, groups/, avatars/:
 * `isCustomerMedia`) needs more than workspace staff: the caller must see
 * a chat, customer document, group message or contact that uses it
 * (migration 382, `customer_media_visible`, under their own row-level
 * security), or hold a pass a screen with its own rules minted for them
 * (`?g=`, `media-grant.ts`: the case desk, case file downloads).
 * CHAT_MEDIA_ACCESS=workspace goes back to workspace staff alone, as does a
 * database without 382 (the function is missing: PGRST202 / 42883), so
 * either deploy order is safe; any other failed check refuses. A failed
 * check logs its error code, never the path.
 *
 * Every refusal is the same 404, so an answer never tells whether a file
 * or a workspace exists.
 */
import { NextResponse } from 'next/server';

import { getCurrentAccount } from '@/lib/auth/account';
import {
  AuthUnavailableError,
  authUnavailableResponse,
} from '@/lib/auth/auth-unavailable';
import { isBankGuest } from '@/lib/auth/roles';
import { streamDeadline } from '@/lib/media/capped-body';
import {
  IMAGE_HEAD_BYTES,
  peekBody,
  tooLargeToDraw,
} from '@/lib/media/image-pixels';
import { chatMediaCheck } from '@/lib/media/chat-media-check';
import {
  chatMediaAccessFromEnv,
  isCustomerMedia,
  isMissingCheckFunction,
} from '@/lib/media/chat-media-scope';
import { MEDIA_GRANT_PARAM, verifyMediaGrant } from '@/lib/media/media-grant';
import { mediaViewer } from '@/lib/media/media-viewer';
import { parseOwnObjectPath, type OwnObjectRef } from '@/lib/media/own-object';
import { ownObjectHeaders } from '@/lib/media/own-object-headers';
import { fetchOwnObject } from '@/lib/media/own-object-server';
import { createClient } from '@/lib/supabase/server';

/** Whether the degraded (workspace-rule) fallback was already logged by this process. */
let warnedDegraded = false;
export const dynamic = 'force-dynamic';

const PREFIX = '/api/media/';
const HEADERS_MS = 15_000;
/** A 100 MB document on a slow phone. */
const BODY_MS = 30 * 60_000;
const ASKED = ['range', 'if-range', 'if-none-match', 'if-modified-since'];

const refuse = (status: 404 | 503 = 404) =>
  NextResponse.json(
    { error: status === 404 ? 'Not found' : 'The file store is not answering' },
    { status, headers: { 'Cache-Control': 'no-store' } }
  );

async function mayRead(
  ref: OwnObjectRef,
  grant: string | null
): Promise<boolean> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) return false;
  const viewer = await mediaViewer(token, ref.accountId, async () => {
    const { accountId, role, userId } = await getCurrentAccount();
    return { accountId, role, userId };
  });
  if (viewer.accountId !== ref.accountId || isBankGuest(viewer.role)) {
    return false;
  }
  if (
    !isCustomerMedia(ref) ||
    chatMediaAccessFromEnv(process.env.CHAT_MEDIA_ACCESS) === 'workspace'
  ) {
    return true;
  }
  if (!viewer.userId) return false;
  if (verifyMediaGrant(grant, viewer.userId, ref.path)) return true;
  const seen = await chatMediaCheck(token, ref.path, async () => {
    const { data: visible, error } = await supabase.rpc(
      'customer_media_visible',
      {
        p_path: ref.path,
      }
    );
    if (error) {
      // The code only, never the path or the message (it can echo both).
      const code = typeof error.code === 'string' ? error.code : 'unknown';
      console.error(`[media] per-chat check failed: ${code}`);
      // 382 not applied yet: the rule from before it, workspace staff,
      // which the caller already passed above. Said once per process in
      // plain words, so a degraded security check is noticed in the log.
      if (isMissingCheckFunction(error.code)) {
        if (!warnedDegraded) {
          warnedDegraded = true;
          console.warn(
            '[media] per-chat check UNAVAILABLE (customer_media_visible missing, migration 382): customer files fall back to the workspace rule'
          );
        }
        return true;
      }
      throw new Error('customer_media_visible failed');
    }
    return visible === true;
  });
  if (!seen) {
    // The folder only: the path names a customer's file.
    console.warn(
      `[media] per-chat check refused a ${ref.path.split('/')[1]}/ file`
    );
  }
  return seen;
}

async function serve(
  request: Request,
  method: 'GET' | 'HEAD'
): Promise<Response> {
  const url = new URL(request.url);
  // From the URL as sent: a decoded parameter can no longer be told from
  // an encoded slash.
  const ref = url.pathname.startsWith(PREFIX)
    ? parseOwnObjectPath(url.pathname.slice(PREFIX.length))
    : null;
  if (!ref) return refuse();

  try {
    if (!(await mayRead(ref, url.searchParams.get(MEDIA_GRANT_PARAM)))) {
      return refuse();
    }
  } catch (err) {
    if (err instanceof AuthUnavailableError) return authUnavailableResponse();
    return refuse();
  }

  const headers: Record<string, string> = {};
  for (const name of ASKED) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const deadline = streamDeadline(HEADERS_MS, BODY_MS);
  let upstream: Response;
  try {
    upstream = await fetchOwnObject(ref, {
      method,
      headers,
      signal: AbortSignal.any([deadline.signal, request.signal]),
    });
  } catch (err) {
    if (!request.signal.aborted) {
      // The name only: an undici error can carry the request.
      console.error('[media] storage read failed:', (err as Error)?.name);
    }
    return refuse(503);
  } finally {
    deadline.started();
  }

  const { status } = upstream;
  if (![200, 206, 304, 416].includes(status)) {
    await upstream.body?.cancel().catch(() => undefined);
    return refuse(
      status >= 500 || status === 408 || status === 429 ? 503 : 404
    );
  }
  const out = ownObjectHeaders(upstream.headers, {
    path: ref.path,
    download: url.searchParams.get('download'),
  });
  if (method === 'HEAD' || status === 304 || status === 416) {
    await upstream.body?.cancel().catch(() => undefined);
    if (status === 416) {
      // Storage's own error body was dropped with its length.
      out.delete('content-length');
      out.set('Cache-Control', 'no-store');
    }
    return new Response(null, { status, headers: out });
  }
  let body: ReadableStream<Uint8Array> | null = upstream.body;
  // A picture about to be drawn: one that claims a billion pixels takes
  // the tab of everyone who opens the chat. It can still be downloaded.
  if (
    body &&
    status === 200 &&
    request.headers.get('sec-fetch-dest') === 'image' &&
    /^image\//.test(out.get('content-type') ?? '')
  ) {
    const peeked = await peekBody(body, IMAGE_HEAD_BYTES);
    if (tooLargeToDraw(peeked.head)) {
      await peeked.body.cancel().catch(() => undefined);
      return NextResponse.json(
        { error: 'This picture is too large to show. Download it instead.' },
        { status: 413, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    body = peeked.body;
  }
  return new Response(body as BodyInit | null, { status, headers: out });
}

export function GET(request: Request): Promise<Response> {
  return serve(request, 'GET');
}

export function HEAD(request: Request): Promise<Response> {
  return serve(request, 'HEAD');
}
