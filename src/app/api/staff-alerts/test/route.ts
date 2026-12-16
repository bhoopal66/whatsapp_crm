// POST /api/staff-alerts/test — "Send me a test": the rule's message (a
// saved rule or a draft, StaffAlertRuleInput + optional rule_id) to the
// CALLER's own personal number, never anyone else's. Owner / admin.
//
// At most STAFF_ALERT_LIMITS.testsPerDay per workspace per local day.
// Every attempt is recorded in the log (staff_alert_record_test); a
// recording failure is logged, not fatal. Answers:
//   200 { status: 'sent', text, sent_from? } — sent_from names the number
//       that stood in when the one these messages go from (the rule's own,
//       or the number for automatic messages, 443) could not send
//       (any-number.ts)
//   409 { error: 'no_own_number' } — the caller has no number here
//   429 { error: 'too_many_tests' }
//   409 { error } — the number or template cannot send (no_channel,
//       channel_unusable, number_disconnected, template_missing,
//       number_daily_limit); 502 { error } — the gateway failed.
// `error` on a send failure is the log's code (`code` or `code: detail`).

import { randomUUID } from 'node:crypto';

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { isUuid } from '@/lib/coordinators/errors';
import { sendFromAnyNumber } from '@/lib/staff-alerts/any-number';
import { staffAlertVars } from '@/lib/staff-alerts/render';
import { sendStaffAlert } from '@/lib/staff-alerts/send';
import {
  STAFF_ALERT_LIMITS,
  type StaffAlertTestResponse,
} from '@/lib/staff-alerts/types';
import { parseStaffAlertRuleInput } from '@/lib/staff-alerts/validate';
import {
  localDateIn,
  staffAlertTimeZone,
  startOfLocalDay,
} from '@/lib/staff-alerts/zone';
import { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import { loadAutomationNumber, loadChannels } from '@/lib/whatsapp/channels';
import { sendTemplate, sendText } from '@/lib/whatsapp/provider';

import { loadSendConfig } from '../shared';

const WHERE = 'POST /api/staff-alerts/test';

/** Codes that mean the rule's number or template cannot send. */
const CONFIG_ERRORS = new Set([
  'no_channel',
  'channel_unusable',
  'number_disconnected',
  'template_missing',
  'number_daily_limit',
]);

function serverError(what: string, code: string | undefined) {
  console.error(`[${WHERE}] ${what}:`, code);
  return NextResponse.json(
    { error: 'Could not send the test' },
    { status: 500 }
  );
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as unknown;
    let ruleId: string | null = null;
    let draft: unknown = body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const { rule_id, ...rest } = body as Record<string, unknown>;
      if (rule_id !== undefined && rule_id !== null) {
        if (!isUuid(rule_id)) {
          return NextResponse.json(
            { error: 'Invalid rule id', field: 'rule_id' },
            { status: 400 }
          );
        }
        ruleId = rule_id;
      }
      draft = rest;
    }
    const parsed = parseStaffAlertRuleInput(draft);
    if (!parsed.ok) {
      return NextResponse.json(
        { error: parsed.error, field: parsed.field },
        { status: 400 }
      );
    }
    const input = parsed.value;
    const admin = supabaseAdmin();
    const config = await loadSendConfig(admin, accountId, input, WHERE);
    if (!config.ok) return config.response;

    // A rule id of another workspace would fail the recording, and an
    // unrecorded test would not count towards the daily limit.
    if (ruleId) {
      const rule = await supabase
        .from('staff_alert_rules')
        .select('id')
        .eq('id', ruleId)
        .eq('account_id', accountId)
        .maybeSingle();
      if (rule.error) return serverError('rule read', rule.error.code);
      if (!rule.data) {
        return NextResponse.json({ error: 'Rule not found' }, { status: 404 });
      }
    }

    const own = await supabase
      .from('member_whatsapp_numbers')
      .select('phone')
      .eq('account_id', accountId)
      .eq('user_id', userId)
      .maybeSingle();
    if (own.error) return serverError('own number read', own.error.code);
    const phone = (own.data as { phone?: string } | null)?.phone;
    if (!phone) {
      return NextResponse.json({ error: 'no_own_number' }, { status: 409 });
    }

    const now = new Date();
    const zone = await staffAlertTimeZone(supabase, accountId);
    const tests = await admin
      .from('staff_alert_sends')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
      .eq('is_test', true)
      .gte('created_at', startOfLocalDay(zone, now).toISOString());
    if (tests.error) return serverError('test count', tests.error.code);
    if ((tests.count ?? 0) >= STAFF_ALERT_LIMITS.testsPerDay) {
      return NextResponse.json({ error: 'too_many_tests' }, { status: 429 });
    }

    let channels;
    let automation;
    try {
      automation = await loadAutomationNumber(admin, accountId);
      channels = await loadChannels(admin, accountId);
    } catch (err) {
      return serverError('channels', err instanceof Error ? err.name : '');
    }
    const channel = channels.find((c) => c.id === input.channel_id) ?? null;

    const profile = await supabase
      .from('profiles')
      .select('full_name')
      .eq('account_id', accountId)
      .eq('user_id', userId)
      .maybeSingle();
    if (profile.error) console.error(`[${WHERE}] name:`, profile.error.code);
    const fullName =
      (profile.data as { full_name?: string | null } | null)?.full_name ?? '';

    const { outcome, from } = await sendFromAnyNumber({
      wanted: channel,
      channels,
      automation,
      send: (req) =>
        sendStaffAlert(
          { admin, sendText, sendTemplate, checkAutoStartAllowed },
          req
        ),
      req: {
        accountId,
        template: config.template,
        phone,
        messageText: input.message_text,
        templateParams: input.template_params,
        vars: staffAlertVars({
          fullName,
          observed: 0,
          rule: input,
          localDate: localDateIn(zone, now),
        }),
        idempotencyKey: `staff-alert-test:${randomUUID()}`,
      },
    });

    const sent = outcome.outcome === 'sent';
    try {
      const { error } = await admin.rpc('staff_alert_record_test', {
        p_account: accountId,
        p_requested_by: userId,
        p_rule_id: ruleId,
        p_rule_name: input.name,
        p_status: sent ? 'sent' : 'failed',
        p_message_text: outcome.text,
        p_provider_message_id:
          outcome.outcome === 'sent' ? outcome.messageId : null,
        p_error: outcome.outcome === 'sent' ? null : outcome.error,
      });
      if (error) console.error(`[${WHERE}] could not record:`, error.code);
    } catch (err) {
      console.error(
        `[${WHERE}] could not record:`,
        err instanceof Error ? err.name : err
      );
    }

    if (outcome.outcome === 'sent') {
      const expected = automation?.channel.id ?? channel?.id;
      const ok: StaffAlertTestResponse = {
        status: 'sent',
        text: outcome.text,
        ...(from && from.id !== expected ? { sent_from: from.name } : {}),
      };
      return NextResponse.json(ok);
    }
    const code = outcome.error.split(':')[0];
    return NextResponse.json(
      { error: outcome.error },
      { status: CONFIG_ERRORS.has(code) ? 409 : 502 }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
