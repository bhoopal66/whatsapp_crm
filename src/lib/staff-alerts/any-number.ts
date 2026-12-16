/**
 * One message to a staff member from whichever company number can send it:
 * the wanted number first, then the connected linked-device numbers in
 * turn. The next one is asked only while it is certain that nothing went
 * out. Used by the rules, their test, the To submit summaries and the
 * case follow-up.
 *
 * A Meta number never stands in: it may only send a template.
 *
 * Never logs a phone number or a message. Server-only.
 */
import {
  isLinkedDeviceProvider,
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
  wanted: WhatsAppChannel | 'any',
  req: AnyNumberRequest['req']
): AnyNumberRequest['req'] | null {
  if (wanted === 'any' || wanted.provider !== 'meta')
    return req.messageText.trim() ? { ...req, template: null } : null;
  const { template } = req;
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
  wanted,
  channels,
  req,
  send,
  before,
}: AnyNumberRequest): Promise<AnyNumberResult> {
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
    const { result, ended } = await ask(wanted, req, false);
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
