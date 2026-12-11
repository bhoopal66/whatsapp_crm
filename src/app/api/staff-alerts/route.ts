// /api/staff-alerts — Settings → Staff alerts (migration 415). Owner /
// admin only, the caller's active workspace; RLS (admins of the active
// account) is the enforcement point for every rule read and write.
//
// GET  -> StaffAlertsListResponse: rules oldest first, the latest run of
//         each, the workspace clock. Before 415: empty lists.
// POST StaffAlertRuleInput -> 201 { rule }. 400 { error, field } for a bad
//      rule or sending number, 409 at the rule limit, 500 otherwise.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import type {
  StaffAlertRun,
  StaffAlertsListResponse,
} from '@/lib/staff-alerts/types';
import { parseStaffAlertRuleInput } from '@/lib/staff-alerts/validate';
import { staffAlertTimeZone } from '@/lib/staff-alerts/zone';

import {
  isMissingTable,
  loadSendConfig,
  normaliseRule,
  saveErrorResponse,
} from './shared';

/** Runs read to find each rule's latest: 50 rules, 20 days of checks. */
const RUNS_READ = 1000;

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const timezone = await staffAlertTimeZone(supabase, accountId);

    const rules = await supabase
      .from('staff_alert_rules')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: true });
    if (rules.error) {
      if (isMissingTable(rules.error)) {
        const empty: StaffAlertsListResponse = {
          rules: [],
          runs: [],
          timezone,
        };
        return NextResponse.json(empty);
      }
      console.error('[GET /api/staff-alerts] rules:', rules.error.code);
      return NextResponse.json(
        { error: 'Could not load the rules' },
        { status: 500 }
      );
    }

    const runs = await supabase
      .from('staff_alert_runs')
      .select('rule_id, local_date, ran_at, matched')
      .eq('account_id', accountId)
      .order('ran_at', { ascending: false })
      .limit(RUNS_READ);
    if (runs.error && !isMissingTable(runs.error)) {
      console.error('[GET /api/staff-alerts] runs:', runs.error.code);
      return NextResponse.json(
        { error: 'Could not load the rules' },
        { status: 500 }
      );
    }
    const latest = new Map<string, StaffAlertRun>();
    for (const run of (runs.data ?? []) as StaffAlertRun[]) {
      if (!latest.has(run.rule_id)) latest.set(run.rule_id, run);
    }

    const body: StaffAlertsListResponse = {
      rules: (rules.data ?? []).map(normaliseRule),
      runs: [...latest.values()],
      timezone,
    };
    return NextResponse.json(body);
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const parsed = parseStaffAlertRuleInput(
      await request.json().catch(() => null)
    );
    if (!parsed.ok) {
      return NextResponse.json(
        { error: parsed.error, field: parsed.field },
        { status: 400 }
      );
    }
    const config = await loadSendConfig(
      supabaseAdmin(),
      accountId,
      parsed.value,
      'POST /api/staff-alerts'
    );
    if (!config.ok) return config.response;

    const { data, error } = await supabase
      .from('staff_alert_rules')
      .insert({ ...parsed.value, account_id: accountId })
      .select('*')
      .single();
    if (error || !data) {
      return saveErrorResponse(error ?? {}, 'POST /api/staff-alerts');
    }
    return NextResponse.json({ rule: normaliseRule(data) }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
