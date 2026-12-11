// /api/staff-alerts/[id] — one staff alert rule (migration 415). Owner /
// admin only; every write goes through the caller's RLS client and is
// filtered by the active workspace, so another workspace's id is a 404.
//
// PUT    StaffAlertRuleInput -> { rule }: replaces every editable field
//        (a key left out takes its default, as on create).
// PATCH  { enabled: boolean } -> { rule }: switch on or off.
// DELETE -> { ok: true }.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { isUuid } from '@/lib/coordinators/errors';
import { parseStaffAlertRuleInput } from '@/lib/staff-alerts/validate';

import { loadSendConfig, normaliseRule, saveErrorResponse } from '../shared';

type Params = { params: Promise<{ id: string }> };

const BAD_ID = () =>
  NextResponse.json({ error: 'Invalid rule id' }, { status: 400 });
const NOT_FOUND = () =>
  NextResponse.json({ error: 'Rule not found' }, { status: 404 });

export async function PUT(request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return BAD_ID();
    const parsed = parseStaffAlertRuleInput(
      await request.json().catch(() => null)
    );
    if (!parsed.ok) {
      return NextResponse.json(
        { error: parsed.error, field: parsed.field },
        { status: 400 }
      );
    }
    const where = 'PUT /api/staff-alerts/[id]';
    const config = await loadSendConfig(
      supabaseAdmin(),
      accountId,
      parsed.value,
      where
    );
    if (!config.ok) return config.response;

    const { data, error } = await supabase
      .from('staff_alert_rules')
      .update(parsed.value)
      .eq('id', id)
      .eq('account_id', accountId)
      .select('*')
      .maybeSingle();
    if (error) return saveErrorResponse(error, where);
    if (!data) return NOT_FOUND();
    return NextResponse.json({ rule: normaliseRule(data) });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return BAD_ID();
    const body = (await request.json().catch(() => null)) as unknown;
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      typeof (body as { enabled?: unknown }).enabled !== 'boolean'
    ) {
      return NextResponse.json(
        { error: 'Send { enabled: true } or { enabled: false }.' },
        { status: 400 }
      );
    }
    const { data, error } = await supabase
      .from('staff_alert_rules')
      .update({ enabled: (body as { enabled: boolean }).enabled })
      .eq('id', id)
      .eq('account_id', accountId)
      .select('*')
      .maybeSingle();
    if (error) return saveErrorResponse(error, 'PATCH /api/staff-alerts/[id]');
    if (!data) return NOT_FOUND();
    return NextResponse.json({ rule: normaliseRule(data) });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return BAD_ID();
    const { data, error } = await supabase
      .from('staff_alert_rules')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
      .select('id');
    if (error) {
      console.error('[DELETE /api/staff-alerts/[id]]', error.code);
      return NextResponse.json(
        { error: 'Could not delete the rule' },
        { status: 500 }
      );
    }
    if (!data || data.length === 0) return NOT_FOUND();
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
