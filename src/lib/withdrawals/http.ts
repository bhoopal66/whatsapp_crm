/**
 * Route helpers for the withdrawal and follow-up screens (migration 429).
 * TENANCY: every route checks that the request / question / check / case
 * belongs to the caller's ACTIVE account before a person-facing RPC
 * (case_role ignores which workspace is active, cases.md).
 */
import { NextResponse } from 'next/server';

import {
  ForbiddenError,
  toErrorResponse,
  UnauthorizedError,
} from '@/lib/auth/account';
import { AuthUnavailableError } from '@/lib/auth/auth-unavailable';
import { WorkspaceChangedError } from '@/lib/auth/workspace-changed';
import { CaseHttpError, isUuid } from '@/lib/cases/http';

import {
  isRefusalCode,
  NOT_FOUND_CODES,
  REFUSAL_TEXT,
  type RefusalCode,
} from './questions';

export class WithdrawalRefusedError extends Error {
  override readonly name = 'WithdrawalRefusedError';
  constructor(readonly code: RefusalCode) {
    super(code);
  }
}

export class WithdrawalStoreError extends Error {
  override readonly name = 'WithdrawalStoreError';
  constructor(
    readonly fn: string,
    readonly sqlState: string | null
  ) {
    super(fn);
  }
}

/** Turns a PostgREST error into a refusal (HINT = the code) or a store failure. */
export function check(
  fn: string,
  error: { code?: string | null; hint?: string | null } | null
): void {
  if (!error) return;
  if (isRefusalCode(error.hint)) throw new WithdrawalRefusedError(error.hint);
  throw new WithdrawalStoreError(fn, error.code ?? null);
}

export function refusalStatus(code: RefusalCode): number {
  if (NOT_FOUND_CODES.includes(code)) return 404;
  if (code === 'NOT_ALLOWED' || code === 'SAME_PERSON' || code === 'OWN_CASE')
    return 403;
  if (
    code === 'ALREADY_OPEN' ||
    code === 'ALREADY_ANSWERED' ||
    code === 'REQUEST_MOVED_ON' ||
    code === 'NOT_READY' ||
    code === 'NOT_APPROVED' ||
    code === 'NOT_CANCELLABLE' ||
    code === 'CASE_CLOSED' ||
    code === 'NOTHING_TO_VERIFY'
  )
    return 409;
  return 422;
}

export function withdrawalErrorResponse(
  err: unknown,
  route: string
): NextResponse {
  if (err instanceof WithdrawalRefusedError)
    return NextResponse.json(
      { error: REFUSAL_TEXT[err.code], code: err.code },
      { status: refusalStatus(err.code) }
    );
  if (err instanceof CaseHttpError)
    return NextResponse.json(err.body, { status: err.status });
  if (
    err instanceof UnauthorizedError ||
    err instanceof ForbiddenError ||
    err instanceof WorkspaceChangedError ||
    err instanceof AuthUnavailableError
  )
    return toErrorResponse(err);
  if (err instanceof WithdrawalStoreError)
    console.error(
      `[withdrawals] ${route} store failure:`,
      err.fn,
      err.sqlState
    );
  else
    console.error(
      `[withdrawals] ${route} unexpected failure:`,
      err instanceof Error ? err.name : typeof err
    );
  return NextResponse.json({ error: 'Something went wrong' }, { status: 500 });
}

/** 404 unless the row exists and belongs to the caller's active account. */
export async function assertInAccount(
  admin: {
    rpc: (
      fn: string,
      args: Record<string, unknown>
    ) => PromiseLike<{
      data: unknown;
      error: { code?: string | null; hint?: string | null } | null;
    }>;
  },
  kind: 'request' | 'question' | 'check',
  id: string,
  accountId: string
): Promise<void> {
  if (!isUuid(id)) throw new CaseHttpError(404, 'Not found');
  const { data, error } = await admin.rpc('case_withdrawal_account', {
    p_kind: kind,
    p_id: id,
  });
  check('case_withdrawal_account', error);
  if (data !== accountId) throw new CaseHttpError(404, 'Not found');
}
