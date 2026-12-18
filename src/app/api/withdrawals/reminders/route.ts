// GET / PUT /api/withdrawals/reminders — the coordinator's reminders
// (migration 454): the switch, the Compass statuses that mean "not
// submitted yet" (asked why every day) and "in bank fulfilment" (asked for
// the bank's feedback every N days), and N. They run inside the daily
// follow-up, so they act only while it is switched on
// (/api/withdrawals/settings). Owners and admins.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { badRequest, readJsonObject } from '@/lib/cases/http';
import { supabaseAdmin } from '@/lib/submission-groups/server';
import { check, withdrawalErrorResponse } from '@/lib/withdrawals/http';
import {
  BANK_EVERY_DAYS_DEFAULT,
  DEFAULT_BANK_STATUSES,
  DEFAULT_SUBMIT_STATUSES,
  REMINDER_LIMITS,
} from '@/lib/withdrawals/questions';

function list(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
    ? (v as string[])
    : null;
}

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const { data, error } = await supabaseAdmin().rpc(
      'case_followup_settings_get',
      { p_account: ctx.accountId }
    );
    check('case_followup_settings_get', error);
    const row = (data as Array<Record<string, unknown>> | null)?.[0] ?? null;
    return NextResponse.json({
      followupEnabled: row?.enabled === true,
      enabled: row ? row.coordinator_reminders !== false : true,
      submitStatuses: list(row?.submit_statuses) ?? [
        ...DEFAULT_SUBMIT_STATUSES,
      ],
      bankStatuses: list(row?.bank_statuses) ?? [...DEFAULT_BANK_STATUSES],
      bankEveryDays:
        typeof row?.bank_every_days === 'number'
          ? row.bank_every_days
          : BANK_EVERY_DAYS_DEFAULT,
    });
  } catch (err) {
    return withdrawalErrorResponse(err, 'coordinator reminders');
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = await readJsonObject(request);
    if (!body) throw badRequest('JSON object expected');
    const submit = list(body.submitStatuses ?? [...DEFAULT_SUBMIT_STATUSES]);
    const bank = list(body.bankStatuses ?? [...DEFAULT_BANK_STATUSES]);
    if (!submit || !bank)
      throw badRequest('submitStatuses and bankStatuses must be string lists');
    for (const l of [submit, bank])
      if (
        l.length > REMINDER_LIMITS.statusesMax ||
        l.some((s) => s.length > REMINDER_LIMITS.statusMax)
      )
        throw badRequest(
          `at most ${REMINDER_LIMITS.statusesMax} statuses of ${REMINDER_LIMITS.statusMax} characters`
        );
    const every = Number(body.bankEveryDays ?? BANK_EVERY_DAYS_DEFAULT);
    const { error } = await supabaseAdmin().rpc(
      'case_coordinator_reminder_settings_set',
      {
        p_actor: ctx.userId,
        p_account: ctx.accountId,
        p_enabled: body.enabled !== false,
        p_submit: submit,
        p_bank: bank,
        p_every: Number.isInteger(every) ? every : 0,
      }
    );
    check('case_coordinator_reminder_settings_set', error);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return withdrawalErrorResponse(err, 'coordinator reminders');
  }
}
