// ============================================================
// POST /api/call-trial/step { locale? } → StepOutcome — one step of the
// call analysis trial (lib/call-trial/run.ts): one recording sent to
// Together AI to be written down, or one text to be read. The open page
// asks again until nothing is left, a few at a time. Owners and admins
// only. Sends a customer's recording outside: lib/call-trial/run.ts asks
// the workspace's AI transfer rule first.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { runTrialStep } from '@/lib/call-trial/run';
import { shutdownSignal } from '@/lib/metrics/shutdown';
import { jsonObject } from '@/lib/pbx/calls';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { DEFAULT_LOCALE, isLocale } from '@/i18n/locales';

export const maxDuration = 100;

export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('admin');
    const limit = checkRateLimit(
      `call-trial-step:${accountId}`,
      RATE_LIMITS.callTrialStep
    );
    if (!limit.success) return rateLimitResponse(limit);
    const locale = (await jsonObject(request))?.locale;
    const outcome = await runTrialStep({
      db: supabaseAdmin(),
      accountId,
      locale: isLocale(locale) ? locale : DEFAULT_LOCALE,
      signal: shutdownSignal(),
    });
    return NextResponse.json(outcome, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
