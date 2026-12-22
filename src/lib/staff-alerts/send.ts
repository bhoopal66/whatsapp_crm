/**
 * Staff alerts (415): one warning to one staff member's personal number.
 *
 * Not a customer message: no contact, conversation or `messages` row; the
 * runner records the outcome in 415's own log (staff_alert_finish).
 *
 * At most once. Only a refusal that certainly sent nothing and will pass
 * on its own (a pacing or rate limit) comes back as 'retry'. A gateway
 * 503 leaves it unknown whether the message went out (provider.ts), so
 * it is retried only on OpenWA, where the retry carries the same
 * Idempotency-Key and the gateway drops a repeat; elsewhere it is failed
 * 'uncertain' like a timeout or an unclear answer, and never resent.
 *
 * Gateways are reached only through provider.ts; the error classes are
 * read for their fields, as hr/automsg/failure.ts does.
 *
 * Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import type { WhatsAppChannel } from '@/lib/whatsapp/channels';
import { MetaError } from '@/lib/whatsapp/meta-api';
import { OpenWAError } from '@/lib/whatsapp/openwa-api';
import {
  describeSendFailure,
  isDefiniteSendRefusal,
  isGatewayUnavailable,
  type sendTemplate,
  type sendText,
} from '@/lib/whatsapp/provider';
import { gatewayErrorFields } from '@/lib/whatsapp/send-message';
import { renderTemplateBody } from '@/lib/whatsapp/template-body';
import { WhapiError } from '@/lib/whatsapp/whapi-api';
import type { MessageTemplate } from '@/types';

import { renderStaffAlertText, templateBodyParams } from './render';
import type {
  StaffAlertError,
  StaffAlertPlaceholder,
  StaffAlertVars,
} from './types';
import { staffAlertTemplateProblem } from './template-check';
import { STAFF_ALERT_TEMPLATE_PROBLEM_TEXT } from './validate';

export type StaffAlertSendOutcome =
  | { outcome: 'sent'; text: string; messageId: string }
  | {
      outcome: 'failed' | 'skipped' | 'retry';
      text: string | null;
      error: string;
    };

export interface StaffAlertSendDeps {
  /** Service role: the team-activity guard is granted to it only. */
  admin: SupabaseClient;
  sendText: typeof sendText;
  sendTemplate: typeof sendTemplate;
  checkAutoStartAllowed: typeof checkAutoStartAllowed;
}

/** A `message_templates` row as read with the service role. */
export type StaffAlertTemplate = MessageTemplate & { account_id: string };

export interface StaffAlertSendRequest {
  accountId: string;
  channel: WhatsAppChannel | null;
  template: StaffAlertTemplate | null;
  /** The stored digits (member_whatsapp_numbers): every provider takes them. */
  phone: string;
  messageText: string;
  templateParams: readonly StaffAlertPlaceholder[];
  vars: StaffAlertVars;
  /** Stable across attempts of one send, so OpenWA never sends it twice. */
  idempotencyKey: string;
}

export const STAFF_ALERT_ERROR_MAX = 300;

/**
 * Without what a log must not hold: links, tokens, the phone number or
 * any long run of digits.
 */
function masked(detail: string, phone: string): string {
  let d = detail;
  if (phone.length >= 5) d = d.split(phone).join('[number]');
  return d
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [token]')
    .replace(/[A-Za-z0-9_\-.~+/=]{32,}/g, '[token]')
    .replace(/\+?\d[\d\s-]{5,}\d/g, '[number]')
    .replace(/\s+/g, ' ')
    .trim();
}

/** `code: detail`, masked, at most 300 characters. */
export function staffAlertError(
  code: StaffAlertError,
  detail: string | null,
  phone: string
): string {
  if (!detail) return code;
  return `${code}: ${masked(detail, phone)}`.slice(0, STAFF_ALERT_ERROR_MAX);
}

/** A refusal that sent nothing and passes on its own: pacing, rate limits. */
function isTransientRefusal(err: unknown): boolean {
  if (err instanceof OpenWAError)
    return err.isPacingLimited || err.status === 429;
  if (err instanceof MetaError) return err.isRateLimited;
  if (err instanceof WhapiError) return err.status === 429;
  return false;
}

function classify(
  err: unknown,
  text: string,
  phone: string,
  provider: WhatsAppChannel['provider']
): StaffAlertSendOutcome {
  const detail = describeSendFailure(err);
  if (isGatewayUnavailable(err) && provider === 'openwa') {
    return {
      outcome: 'retry',
      text,
      error: staffAlertError('gateway_unavailable', detail, phone),
    };
  }
  // A refusal, retried: after the last attempt the log names the cause.
  if (isDefiniteSendRefusal(err) && isTransientRefusal(err)) {
    return {
      outcome: 'retry',
      text,
      error: staffAlertError('gateway_refused', detail, phone),
    };
  }
  if (isDefiniteSendRefusal(err)) {
    return {
      outcome: 'failed',
      text,
      error: staffAlertError('gateway_refused', detail, phone),
    };
  }
  return {
    outcome: 'failed',
    text,
    error: staffAlertError('uncertain', detail, phone),
  };
}

export async function sendStaffAlert(
  deps: StaffAlertSendDeps,
  req: StaffAlertSendRequest
): Promise<StaffAlertSendOutcome> {
  const { channel, accountId, phone } = req;
  if (!channel) return { outcome: 'failed', text: null, error: 'no_channel' };
  if (channel.accountId !== accountId || channel.isPersonal) {
    return { outcome: 'failed', text: null, error: 'channel_unusable' };
  }
  if (channel.status !== 'connected') {
    return { outcome: 'failed', text: null, error: 'number_disconnected' };
  }

  let text: string;
  let attempt: () => Promise<{ messageId: string }>;
  const provider = channel.provider;
  switch (provider) {
    case 'meta': {
      const template = req.template;
      if (!template || template.account_id !== accountId) {
        return { outcome: 'failed', text: null, error: 'template_missing' };
      }
      // Meta would refuse it on every send (template-check.ts).
      const problem = staffAlertTemplateProblem(template);
      if (problem) {
        return {
          outcome: 'failed',
          text: null,
          error: staffAlertError(
            'template_missing',
            STAFF_ALERT_TEMPLATE_PROBLEM_TEXT[problem],
            phone
          ),
        };
      }
      const bodyParams = templateBodyParams(req.templateParams, req.vars);
      text = renderTemplateBody(template.body_text, bodyParams);
      attempt = () =>
        deps.sendTemplate({
          channel,
          to: phone,
          template,
          bodyParams,
          idempotencyKey: req.idempotencyKey,
        });
      break;
    }
    case 'whapi':
    case 'openwa': {
      // Team activity's daily new-chat limit for the number. It fails open.
      const guard = await deps.checkAutoStartAllowed(
        deps.admin,
        accountId,
        null,
        channel
      );
      if (guard.blocked)
        return { outcome: 'skipped', text: null, error: 'number_daily_limit' };
      const body = renderStaffAlertText(req.messageText, req.vars);
      text = body;
      attempt = () =>
        deps.sendText({
          channel,
          to: phone,
          text: body,
          idempotencyKey: req.idempotencyKey,
        });
      break;
    }
    default: {
      const never: never = provider;
      return {
        outcome: 'failed',
        text: null,
        error: `channel_unusable: unknown provider ${String(never)}`,
      };
    }
  }

  try {
    const res = await attempt();
    return { outcome: 'sent', text, messageId: res.messageId };
  } catch (err) {
    // The row says it in plain words; what the gateway answered is only here.
    const { status, code, message } = gatewayErrorFields(err);
    console.error(
      `[staff-alerts] ${provider} did not send from number ${channel.id}:`,
      { status, code, message: masked(message, phone) }
    );
    return classify(err, text, phone, channel.provider);
  }
}
