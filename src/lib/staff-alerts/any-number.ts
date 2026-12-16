/**
 * One message to a staff member from whichever company number can send it:
 * the wanted number first, then the connected linked-device numbers in
 * turn. The next one is asked only while it is certain that nothing went
 * out. Used by the rules, their test, the To submit summaries and the
 * case follow-up.
 *
 * A workspace that scanned a number for these messages alone (443) sends
 * them all from it; another number then sends only while that one cannot,
 * and only if the workspace allows it.
 *
 * A Meta number never stands in: it may only send a template.
 *
 * Never logs a phone number or a message. Server-only.
 */
import {
  isLinkedDeviceProvider,
  type AutomationNumber,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import { renderTemplateBody } from '@/lib/whatsapp/template-body';

import { templateBodyParams } from './render';
import {
  staffAlertError,
  type StaffAlertSendOutcome,
  type StaffAlertSendRequest,
} from './send';
import { staffAlertTemplateProblem } from './template-check';
import { STAFF_ALERT_PLACEHOLDERS, type StaffAlertVars } from './types';
import { splitError } from './view';

/**
 * The refusals that certainly sent nothing: the next number may try, and
 * 438's claim hands a summary out again later (the same list there).
 */
export const NOTHING_SENT: readonly string[] = [
  'number_disconnected',
  'number_daily_limit',
  'gateway_refused',
];

/** For a text that is ready: a "{name}" in it stays as it is. */
export const AS_WRITTEN = Object.fromEntries(
  STAFF_ALERT_PLACEHOLDERS.map((key) => [key, `{${key}}`])
) as StaffAlertVars;

export interface AnyNumberRequest {
  /** The chosen number, null when it is gone; 'any' when none is chosen. */
  wanted: WhatsAppChannel | null | 'any';
  /** The account's numbers (loadChannels). */
  channels: readonly WhatsAppChannel[];
  /** The number for automatic messages (loadAutomationNumber), if any. */
  automation?: AutomationNumber | null;
  req: Omit<StaffAlertSendRequest, 'channel'>;
  send: (req: StaffAlertSendRequest) => Promise<StaffAlertSendOutcome>;
  /** Runs before a number is asked; an outcome ends it there, as it is. */
  before?: (channel: WhatsAppChannel) => Promise<StaffAlertSendOutcome | null>;
}

export interface AnyNumberResult {
  outcome: StaffAlertSendOutcome;
  /** The number that gave the outcome. Never the channel: it holds tokens. */
  from: { id: string; name: string } | null;
}

/** What a stand-in sends; null when there is nothing it could say. */
function standInRequest(
  wanted: AnyNumberRequest['wanted'],
  req: AnyNumberRequest['req']
): AnyNumberRequest['req'] | null {
  const { template } = req;
  const usesTemplate =
    wanted && wanted !== 'any'
      ? wanted.provider === 'meta'
      : !!template && !req.messageText.trim();
  if (!usesTemplate)
    return req.messageText.trim() ? { ...req, template: null } : null;
  // A template Meta would refuse is a setting to fix, not a dropped number.
  if (
    !template ||
    template.account_id !== req.accountId ||
    staffAlertTemplateProblem(template)
  )
    return null;
  const messageText = renderTemplateBody(
    template.body_text,
    templateBodyParams(req.templateParams, req.vars)
  );
  if (!messageText.trim()) return null;
  return {
    ...req,
    template: null,
    templateParams: [],
    messageText,
    vars: AS_WRITTEN,
  };
}

export async function sendFromAnyNumber({
  automation,
  ...request
}: AnyNumberRequest): Promise<AnyNumberResult> {
  if (!automation) return sendFromCompanyNumbers(request, false);

  // It is a linked device: a Meta rule's template goes out as its words.
  const words = standInRequest(request.wanted, request.req);
  if (!words)
    return {
      outcome: { outcome: 'failed', text: null, error: 'template_missing' },
      from: null,
    };
  const own = await sendFromCompanyNumbers(
    { ...request, wanted: automation.channel, channels: [], req: words },
    false
  );
  if (
    !automation.fallback ||
    own.outcome.outcome === 'sent' ||
    own.outcome.outcome === 'retry' ||
    !NOTHING_SENT.includes(splitError(own.outcome.error).code)
  )
    return own;

  // As it would go without that number: the rule's own one first.
  const other = await sendFromCompanyNumbers(
    {
      ...request,
      wanted: request.wanted ?? 'any',
      req: {
        ...request.req,
        idempotencyKey: `${request.req.idempotencyKey}:other`,
      },
    },
    true
  );
  const mayHaveGone =
    other.outcome.outcome === 'sent' ||
    other.outcome.outcome === 'retry' ||
    splitError(other.outcome.error).code === 'uncertain';
  return mayHaveGone ? other : own;
}

async function sendFromCompanyNumbers(
  { wanted, channels, req, send, before }: Omit<AnyNumberRequest, 'automation'>,
  /** The wanted number itself stands in: a retry starts at another one. */
  standingIn: boolean
): Promise<AnyNumberResult> {
  const ask = async (
    channel: WhatsAppChannel | null,
    request: AnyNumberRequest['req'],
    standsIn: boolean
  ): Promise<{ result: AnyNumberResult; ended: boolean }> => {
    const from = channel && {
      id: channel.id,
      name: channel.label?.trim() || channel.phoneNumberId,
    };
    const stop = channel && (await before?.(channel));
    if (stop) return { result: { outcome: stop, from }, ended: true };
    let outcome: StaffAlertSendOutcome;
    try {
      outcome = await send({ ...request, channel });
    } catch (err) {
      // Unknown whether anything went out: never resent.
      outcome = {
        outcome: 'failed',
        text: null,
        error: staffAlertError(
          'uncertain',
          err instanceof Error ? err.message : String(err),
          req.phone
        ),
      };
    }
    if (
      standsIn &&
      outcome.outcome === 'retry' &&
      splitError(outcome.error).code === 'gateway_unavailable'
    ) {
      // It may have gone out, and a retry would go to the wanted number.
      outcome = {
        ...outcome,
        outcome: 'failed',
        error: outcome.error.replace(/^gateway_unavailable/, 'uncertain'),
      };
    }
    const ended =
      outcome.outcome === 'sent' ||
      !NOTHING_SENT.includes(splitError(outcome.error).code);
    return { result: { outcome, from }, ended };
  };

  let refused: AnyNumberResult | null = null;
  if (wanted !== 'any') {
    const { result, ended } = await ask(wanted, req, standingIn);
    // A retry goes out later from this same number, with the same key.
    if (!wanted || ended || result.outcome.outcome === 'retry') return result;
    refused = result;
  }

  const standIn = standInRequest(wanted, req);
  const others = standIn
    ? channels
        .filter(
          (c) =>
            (wanted === 'any' || c.id !== wanted.id) &&
            !c.isPersonal &&
            c.status === 'connected' &&
            isLinkedDeviceProvider(c.provider)
        )
        // The number connected first, so it is the same one every day.
        .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
    : [];
  let last: AnyNumberResult | null = null;
  for (const channel of others) {
    const { result, ended } = await ask(
      channel,
      { ...standIn!, idempotencyKey: `${req.idempotencyKey}:${channel.id}` },
      true
    );
    if (ended) return result;
    last = result;
  }
  return (
    refused ??
    last ?? {
      outcome: { outcome: 'failed', text: null, error: 'number_disconnected' },
      from: null,
    }
  );
}
