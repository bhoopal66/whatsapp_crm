// POST /api/staff-alerts/preview — who a rule (saved or a draft) covers
// now, and who would be warned (migration 415's staff_alert_preview, on
// the caller's client: it checks the admin role itself). Owner / admin.
//
// The editor previews before a number or a name is chosen; neither
// changes who is counted, so a blank name becomes 'Preview' and a blank
// channel_id the nil UUID before the rule is parsed.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import type {
  StaffAlertPreviewPerson,
  StaffAlertPreviewResponse,
} from '@/lib/staff-alerts/types';
import { parseStaffAlertRuleInput } from '@/lib/staff-alerts/validate';
import { staffAlertTimeZone } from '@/lib/staff-alerts/zone';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

function blank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && !v.trim());
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    let body = (await request.json().catch(() => null)) as unknown;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const draft = body as Record<string, unknown>;
      body = {
        ...draft,
        name: blank(draft.name) ? 'Preview' : draft.name,
        channel_id: blank(draft.channel_id) ? NIL_UUID : draft.channel_id,
      };
    }
    const parsed = parseStaffAlertRuleInput(body);
    if (!parsed.ok) {
      return NextResponse.json(
        { error: parsed.error, field: parsed.field },
        { status: 400 }
      );
    }

    const { data, error } = await supabase.rpc('staff_alert_preview', {
      p_rule: parsed.value,
    });
    if (error) {
      if (error.code === '42501') {
        return NextResponse.json(
          { error: 'Only a superadmin or admin can preview a rule.' },
          { status: 403 }
        );
      }
      if (error.code === '22023') {
        return NextResponse.json(
          { error: 'The rule is incomplete.' },
          { status: 400 }
        );
      }
      console.error('[POST /api/staff-alerts/preview]', error.code);
      return NextResponse.json(
        { error: 'Could not preview the rule' },
        { status: 500 }
      );
    }

    const people = ((data ?? []) as StaffAlertPreviewPerson[]).map((p) => ({
      user_id: p.user_id,
      full_name: p.full_name,
      has_number: p.has_number === true,
      observed: Number(p.observed),
      matched: p.matched === true,
    }));
    const out: StaffAlertPreviewResponse = {
      people,
      as_of: new Date().toISOString(),
      timezone: await staffAlertTimeZone(supabase, accountId),
    };
    return NextResponse.json(out);
  } catch (err) {
    return toErrorResponse(err);
  }
}
