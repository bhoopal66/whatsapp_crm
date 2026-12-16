// Staff alerts (415): what the /api/staff-alerts routes share. Server-only.

import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import type { StaffAlertTemplate } from '@/lib/staff-alerts/send';
import {
  STAFF_ALERT_LIMITS,
  type StaffAlertRule,
  type StaffAlertRuleInput,
} from '@/lib/staff-alerts/types';
import { checkSendConfig } from '@/lib/staff-alerts/validate';
import type { WhatsAppProvider } from '@/lib/whatsapp/channels';

/** Before 415 is applied. */
export function isMissingTable(error: { code?: string } | null): boolean {
  return error?.code === '42P01' || error?.code === 'PGRST205';
}

/** PostgREST gives 'HH:MM:SS' times; the contract is 'HH:MM'. */
export function normaliseRule(row: Record<string, unknown>): StaffAlertRule {
  const r = row as unknown as StaffAlertRule;
  return {
    ...r,
    check_time: String(r.check_time).slice(0, 5),
    count_from: String(r.count_from).slice(0, 5),
    days: (r.days ?? []).map(Number) as StaffAlertRule['days'],
  };
}

type SendConfig =
  | { ok: true; template: StaffAlertTemplate | null }
  | { ok: false; response: NextResponse };

/**
 * The rule's sending number and template, read with the service role but
 * only within the caller's active workspace, checked by checkSendConfig.
 */
export async function loadSendConfig(
  admin: SupabaseClient,
  accountId: string,
  input: StaffAlertRuleInput,
  where: string
): Promise<SendConfig> {
  const failed = (code: string | undefined): SendConfig => {
    console.error(`[${where}] could not read the sending number:`, code);
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Could not check the sending number' },
        { status: 500 }
      ),
    };
  };

  let channel: {
    accountId: string;
    provider: WhatsAppProvider;
    isPersonal: boolean;
  } | null = null;
  if (input.channel_id) {
    const { data, error } = await admin
      .from('whatsapp_config')
      .select('id, account_id, provider, is_personal, automation_only')
      .eq('id', input.channel_id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) return failed(error.code);
    const row = data as {
      account_id: string;
      provider: WhatsAppProvider;
      is_personal: boolean | null;
      automation_only: boolean | null;
    } | null;
    // The number for automatic messages (443) sends every alert as it is;
    // a rule names the one to use without it.
    channel =
      row && row.automation_only !== true
        ? {
            accountId: row.account_id,
            provider: row.provider,
            isPersonal: row.is_personal === true,
          }
        : null;
  }

  let template: StaffAlertTemplate | null = null;
  if (input.template_id) {
    const { data, error } = await admin
      .from('message_templates')
      .select('*')
      .eq('id', input.template_id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) return failed(error.code);
    template = (data as StaffAlertTemplate | null) ?? null;
  }

  const check = checkSendConfig(input, { channel, template, accountId });
  if (!check.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: check.error, field: check.field },
        { status: 400 }
      ),
    };
  }
  return { ok: true, template };
}

/** A refused write of staff_alert_rules: 415's trigger, CHECKs, the rest. */
export function saveErrorResponse(
  error: { code?: string; hint?: string | null },
  where: string
): NextResponse {
  if (error.code === '22023' && error.hint === 'too_many_rules') {
    return NextResponse.json(
      {
        error: `A workspace can have at most ${STAFF_ALERT_LIMITS.rulesPerWorkspace} staff alert rules.`,
      },
      { status: 409 }
    );
  }
  if (error.code === '22023' && error.hint === 'channel_unusable') {
    return NextResponse.json(
      {
        error: 'Pick a company number of this workspace.',
        field: 'channel_id',
      },
      { status: 400 }
    );
  }
  if (error.code === '22023' && error.hint === 'template_unusable') {
    return NextResponse.json(
      {
        error: 'Pick a template of this workspace.',
        field: 'template_id',
      },
      { status: 400 }
    );
  }
  if (error.code === '23514') {
    return NextResponse.json(
      { error: 'The rule has a value that is not allowed.' },
      { status: 400 }
    );
  }
  console.error(`[${where}] could not save the rule:`, error.code);
  return NextResponse.json(
    { error: 'Could not save the rule' },
    { status: 500 }
  );
}
