import { NextResponse } from 'next/server';

import { AiError } from '@/lib/ai/types';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { sendCopilotMessage } from '@/lib/copilot/agent';
import { readCopilotConfig } from '@/lib/copilot/config';
import { copilotMessage } from '@/lib/copilot/stream';
import { openSession, sealSession } from '@/lib/copilot/token';
import { assertAiTransfer } from '@/lib/privacy/ai-transfer';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

/** The purpose the transfer log records (Settings → Privacy). */
export const COPILOT_TRANSFER_PURPOSE = 'copilot';

/**
 * GET /api/copilot/message → { configured }: whether the screen can talk
 * to a Copilot at all (owners and admins only).
 */
export async function GET() {
  try {
    await requireRole('admin');
    return NextResponse.json(
      { configured: readCopilotConfig(process.env) !== null },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/copilot/message  { message, handle? } → { handle }
 *
 * A person's message to the Copilot (docs/copilot.md): owners and admins
 * only, 503 while the Copilot is not set up. With no handle it starts a
 * session; with one, the handle must have been sealed for this person in
 * this workspace (the agent itself does not check who uses a session).
 * The Copilot answers with Anthropic from what it reads in the CRM, so
 * each message passes the workspace's AI transfer rule first (logged;
 * refused with 451 while a required legal basis is missing).
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const cfg = readCopilotConfig(process.env);
    if (!cfg)
      return NextResponse.json(
        { error: 'The Copilot is not set up' },
        { status: 503 }
      );
    const limit = checkRateLimit(
      `copilot-message:${ctx.userId}`,
      RATE_LIMITS.copilotMessage
    );
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as {
      message?: unknown;
      handle?: unknown;
    } | null;
    const message = copilotMessage(body?.message);
    if (!message)
      return NextResponse.json({ error: 'invalid message' }, { status: 400 });
    const who = { workspaceId: ctx.accountId, userId: ctx.userId };
    let sessionId: string | null = null;
    if (body?.handle !== undefined && body.handle !== null) {
      sessionId = openSession(cfg.secret, who, body.handle);
      if (!sessionId)
        return NextResponse.json({ error: 'unknown session' }, { status: 404 });
    }
    try {
      await assertAiTransfer(
        { accountId: ctx.accountId, provider: 'anthropic' },
        COPILOT_TRANSFER_PURPOSE,
        null,
        message.length
      );
    } catch (err) {
      if (err instanceof AiError)
        return NextResponse.json(
          { error: err.message, code: err.code },
          { status: 451 }
        );
      throw err;
    }
    const out = await sendCopilotMessage(
      cfg,
      { ...who, role: ctx.role === 'owner' ? 'owner' : 'admin' },
      sessionId,
      message
    );
    if ('status' in out)
      return NextResponse.json(
        {
          error:
            out.status === 504
              ? 'The Copilot took too long to answer'
              : 'The Copilot did not answer',
        },
        { status: out.status === 404 || out.status === 504 ? out.status : 502 }
      );
    return NextResponse.json(
      { handle: sealSession(cfg.secret, who, out.sessionId) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
