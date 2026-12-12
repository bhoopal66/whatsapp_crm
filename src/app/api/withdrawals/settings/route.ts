// GET / PUT /api/withdrawals/settings — the daily follow-up's switch, run
// time (Dubai), idle days, the WhatsApp number staff messages go out on and
// the digest person (migration 427). Owners and admins.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { badRequest, isUuid, readJsonObject } from '@/lib/cases/http';
import { supabaseAdmin } from '@/lib/submission-groups/server';
import { check, withdrawalErrorResponse } from '@/lib/withdrawals/http';

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const { data, error } = await supabaseAdmin().rpc(
      'case_followup_settings_get',
      {
        p_account: ctx.accountId,
      }
    );
    check('case_followup_settings_get', error);
    const row = (data as Array<Record<string, unknown>> | null)?.[0] ?? null;
    return NextResponse.json({
      enabled: row?.enabled === true,
      runAt: typeof row?.run_at === 'string' ? row.run_at.slice(0, 5) : '09:00',
      idleDays: typeof row?.idle_days === 'number' ? row.idle_days : 7,
      channelId: row?.channel_id ?? null,
      digestUserId: row?.digest_user_id ?? null,
    });
  } catch (err) {
    return withdrawalErrorResponse(err, 'follow-up settings');
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = await readJsonObject(request);
    if (!body) throw badRequest('JSON object expected');
    const runAt = typeof body.runAt === 'string' ? body.runAt : '09:00';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(runAt))
      throw badRequest('runAt must be HH:MM');
    const idle = Number(body.idleDays ?? 7);
    const channel = body.channelId ?? null;
    const digest = body.digestUserId ?? null;
    if (channel !== null && (typeof channel !== 'string' || !isUuid(channel)))
      throw badRequest('channelId must be a uuid or null');
    if (digest !== null && (typeof digest !== 'string' || !isUuid(digest)))
      throw badRequest('digestUserId must be a uuid or null');
    const { error } = await supabaseAdmin().rpc('case_followup_settings_set', {
      p_actor: ctx.userId,
      p_account: ctx.accountId,
      p_enabled: body.enabled === true,
      p_run_at: runAt,
      p_idle_days: Number.isInteger(idle) ? idle : 0,
      p_channel: channel,
      p_digest_user: digest,
    });
    check('case_followup_settings_set', error);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return withdrawalErrorResponse(err, 'follow-up settings');
  }
}
