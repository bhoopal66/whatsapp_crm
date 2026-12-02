/**
 * Route helpers for /api/desk/judge/* (migration 247). Refusals answer
 * `{ error, code }`; anything else is a 500 logged by function and
 * SQLSTATE only. Jev not configured on this server is 501
 * NOT_CONFIGURED, which leaves intake exactly as it is.
 */
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { DeskBadRequest } from '@/lib/desk/http';

import { JudgeRefusedError, JudgeStoreError, type JudgeRefusal } from './store';

export const JUDGE_REFUSAL_HTTP: Readonly<
  Record<JudgeRefusal, { status: number; text: string }>
> = {
  NOT_ALLOWED: { status: 403, text: 'Not allowed' },
  ITEM_NOT_FOUND: { status: 404, text: 'Upload not found' },
  TRAY_NOT_FOUND: { status: 404, text: 'Document not found' },
  CASE_NOT_FOUND: { status: 404, text: 'Case not found' },
  INVALID: { status: 422, text: 'That request is not valid' },
  STALE: {
    status: 409,
    text: 'The settings changed since you opened them; reload',
  },
};

export function notConfigured(): NextResponse {
  return NextResponse.json(
    {
      error: 'Jev suggestions are not configured on this server',
      code: 'NOT_CONFIGURED',
    },
    { status: 501 }
  );
}

export function judgeErrorResponse(err: unknown, label: string): NextResponse {
  if (err instanceof JudgeRefusedError) {
    const { status, text } = JUDGE_REFUSAL_HTTP[err.reason];
    return NextResponse.json({ error: text, code: err.reason }, { status });
  }
  if (err instanceof DeskBadRequest)
    return NextResponse.json({ error: err.message }, { status: 400 });
  if (err instanceof JudgeStoreError) {
    console.error(`[judge] ${label}: ${err.fn} failed (${err.code ?? '-'})`);
    return NextResponse.json(
      { error: 'Something went wrong' },
      { status: 500 }
    );
  }
  return toErrorResponse(err);
}
