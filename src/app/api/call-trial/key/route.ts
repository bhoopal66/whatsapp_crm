// ============================================================
// /api/call-trial/key — the trial's Together AI key (migration 448).
// Owners and admins only. The key goes in and never comes out: the answer
// says whether one is saved and since when.
//
// PUT    { key } → asks Together whether it takes the key (a free call),
//        then saves it encrypted. One it refuses is not saved: 422
//        { code: 'key_refused' }; Together out of reach: 502 { code }.
// DELETE → removes it.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  loadTrialKey,
  readKeyInput,
  saveTrialKey,
} from '@/lib/call-trial/settings';
import { checkTogetherKey } from '@/lib/call-trial/together';
import { fail, jsonObject } from '@/lib/pbx/calls';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

async function answer(accountId: string) {
  const { key, savedAt } = await loadTrialKey(supabaseAdmin(), accountId);
  return NextResponse.json(
    { key: { saved: key !== null, savedAt } },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

export async function PUT(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `call-trial-key:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);
    const key = readKeyInput((await jsonObject(request))?.key);
    if (!key)
      return fail('Paste the API key from your Together account', 400, {
        code: 'invalid_key',
      });
    const checked = await checkTogetherKey(key, { timeoutMs: 20_000 });
    if (!checked.ok)
      return checked.code === 'key_refused' || checked.code === 'not_allowed'
        ? fail('Together refused this key', 422, { code: 'key_refused' })
        : fail('Together could not be reached', 502, { code: checked.code });
    await saveTrialKey(supabaseAdmin(), accountId, userId, key);
    return await answer(accountId);
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE() {
  try {
    const { accountId, userId } = await requireRole('admin');
    await saveTrialKey(supabaseAdmin(), accountId, userId, null);
    return await answer(accountId);
  } catch (err) {
    return toErrorResponse(err);
  }
}
