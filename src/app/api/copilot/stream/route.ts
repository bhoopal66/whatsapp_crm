import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { openCopilotStream } from '@/lib/copilot/agent';
import { boundedLines, COPILOT_STREAM_MAX_MS } from '@/lib/copilot/bounded-lines';
import { readCopilotConfig } from '@/lib/copilot/config';
import { openSession } from '@/lib/copilot/token';

/**
 * GET /api/copilot/stream?handle=…&from=N → the session's NDJSON stream
 *
 * Passed through as it comes (lib/copilot/stream.ts folds it in the
 * browser). Owners and admins only, and only for a handle sealed for the
 * caller. `from` is the line to resume at after a lease ends.
 */
export async function GET(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const cfg = readCopilotConfig(process.env);
    if (!cfg)
      return NextResponse.json(
        { error: 'The Copilot is not set up' },
        { status: 503 }
      );
    const params = new URL(request.url).searchParams;
    const who = { workspaceId: ctx.accountId, userId: ctx.userId };
    const sessionId = openSession(cfg.secret, who, params.get('handle'));
    if (!sessionId)
      return NextResponse.json({ error: 'unknown session' }, { status: 404 });
    const from = Number(params.get('from') ?? '0');
    if (!Number.isSafeInteger(from) || from < 0)
      return NextResponse.json({ error: 'invalid from' }, { status: 400 });
    const res = await openCopilotStream(
      cfg,
      { ...who, role: ctx.role === 'owner' ? 'owner' : 'admin' },
      sessionId,
      from,
      request.signal
    );
    if (!(res instanceof Response))
      return NextResponse.json(
        { error: 'The Copilot did not answer' },
        { status: res.status === 404 ? 404 : 502 }
      );
    return new Response(boundedLines(res.body as ReadableStream<Uint8Array>, COPILOT_STREAM_MAX_MS), {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
