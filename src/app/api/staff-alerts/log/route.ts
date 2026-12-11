// GET /api/staff-alerts/log?rule_id=<uuid>&limit=<1..200> — the messages
// sent (and attempted) by the workspace's staff alerts, newest first,
// with each person's name (null when they are gone). Owner / admin; read
// on the caller's RLS client, filtered by the active workspace.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isUuid } from '@/lib/coordinators/errors';
import type {
  StaffAlertLogResponse,
  StaffAlertSend,
} from '@/lib/staff-alerts/types';

import { isMissingTable } from '../shared';

const COLUMNS =
  'id, rule_id, rule_name, user_id, local_date, observed_count, status, ' +
  'is_test, attempts, message_text, error, created_at, sent_at';

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const url = new URL(request.url);
    const ruleId = url.searchParams.get('rule_id');
    if (ruleId !== null && !isUuid(ruleId)) {
      return NextResponse.json({ error: 'Invalid rule id' }, { status: 400 });
    }
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? 100 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return NextResponse.json(
        { error: 'limit must be a whole number from 1 to 200' },
        { status: 400 }
      );
    }

    let query = supabase
      .from('staff_alert_sends')
      .select(COLUMNS)
      .eq('account_id', accountId);
    if (ruleId) query = query.eq('rule_id', ruleId);
    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      if (isMissingTable(error)) {
        const empty: StaffAlertLogResponse = { sends: [] };
        return NextResponse.json(empty);
      }
      console.error('[GET /api/staff-alerts/log]', error.code);
      return NextResponse.json(
        { error: 'Could not load the log' },
        { status: 500 }
      );
    }
    const sends = (data ?? []) as unknown as StaffAlertSend[];

    const names = new Map<string, string>();
    const ids = [...new Set(sends.map((s) => s.user_id))];
    if (ids.length > 0) {
      const people = await supabase
        .from('profiles')
        .select('user_id, full_name')
        .eq('account_id', accountId)
        .in('user_id', ids);
      if (people.error) {
        console.error('[GET /api/staff-alerts/log] names:', people.error.code);
      }
      for (const p of (people.data ?? []) as {
        user_id: string;
        full_name: string | null;
      }[]) {
        if (p.full_name) names.set(p.user_id, p.full_name);
      }
    }

    const out: StaffAlertLogResponse = {
      sends: sends.map((s) => ({
        ...s,
        full_name: names.get(s.user_id) ?? null,
      })),
    };
    return NextResponse.json(out);
  } catch (err) {
    return toErrorResponse(err);
  }
}
