// ============================================================
// Outbound webhook event vocabulary — pure, no I/O.
//
// An endpoint subscribes to one or more of these. Adding an event is
// one entry here plus a `dispatchWebhookEvent` call at the source of
// the event (the DB stores subscriptions as a free `text[]`, so no
// migration is needed — same model as API scopes).
// ============================================================

import type { ApiScope } from '@/lib/api-keys/scopes';

// Migration 134: enqueued in SQL (webhook_event_outbox), sent by
// drainWebhookOutbox (outbox.ts) from the automations cron.
export const OUTBOX_EVENTS = [
  'submission_group.ready', // the WhatsApp group of a submission exists
  'submission_group.failed', // creating that WhatsApp group failed (retrying)
  'submission_group.ended', // a submission group ended
  'case.lead_created', // a lead (a case with no submission yet) was opened
  'case.stage_changed', // a case moved stage (in the CRM or from Compass)
  'contact.opted_out', // a contact opted out of messages
  'case.file_ready', // migration 184: a case became File ready
] as const;

export const WEBHOOK_EVENTS = [
  'message.received', // an inbound WhatsApp message landed
  'message.status_updated', // a sent message advanced (sent/delivered/read)
  'conversation.created', // a new conversation was opened for a contact
  ...OUTBOX_EVENTS,
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/**
 * A key subscribes only to what it may read: one of these scopes per
 * event. A case or opt-out event carries customers' numbers, amounts and
 * outcomes, so 'webhooks:manage' alone receives none of them.
 */
export const EVENT_SCOPES: Record<WebhookEvent, readonly ApiScope[]> = {
  'message.received': ['messages:read'],
  'message.status_updated': ['messages:read'],
  'conversation.created': ['conversations:read', 'messages:read'],
  'contact.opted_out': ['contacts:read', 'compass_contacts:read'],
  'submission_group.ready': [
    'submission_groups:read',
    'submission_groups:write',
  ],
  'submission_group.failed': [
    'submission_groups:read',
    'submission_groups:write',
  ],
  'submission_group.ended': [
    'submission_groups:read',
    'submission_groups:write',
  ],
  'case.lead_created': ['submission_groups:read', 'submission_groups:write'],
  'case.stage_changed': ['submission_groups:read', 'submission_groups:write'],
  'case.file_ready': ['submission_groups:read', 'submission_groups:write'],
};

/** The first event the key may not read, or null. An unknown one counts. */
export function forbiddenEvent(
  events: readonly string[],
  scopes: readonly string[]
): string | null {
  return (
    events.find(
      (e) =>
        !(EVENT_SCOPES[e as WebhookEvent] ?? []).some((s) => scopes.includes(s))
    ) ?? null
  );
}

/** Why `event` was refused, for the caller. */
export function forbiddenEventMessage(event: string): string {
  const need = EVENT_SCOPES[event as WebhookEvent] ?? [];
  return need.length === 0
    ? `'${event}' is not an event`
    : `'${event}' needs the ${need.map((s) => `'${s}'`).join(' or ')} scope`;
}

/** Human-readable descriptions (surfaced in docs / a future UI). */
export const WEBHOOK_EVENT_DESCRIPTIONS: Record<WebhookEvent, string> = {
  'message.received': 'An inbound message was received from a contact',
  'message.status_updated':
    'A message you sent changed delivery status (sent/delivered/read/failed)',
  'conversation.created': 'A new conversation was opened',
  'submission_group.ready':
    'The WhatsApp group of a submission was created and is ready',
  'submission_group.failed':
    'Creating the WhatsApp group of a submission failed (it is retried)',
  'submission_group.ended': 'A submission group ended',
  'case.lead_created': 'A lead was opened (a case not yet submitted)',
  'case.stage_changed': 'A case moved to another stage',
  'contact.opted_out': 'A contact opted out of messages',
  'case.file_ready':
    'Every required document of a submitted case is received and checked',
};

/** Type-narrow an unknown value into a valid `WebhookEvent`. */
export function isWebhookEvent(value: unknown): value is WebhookEvent {
  return (
    typeof value === 'string' &&
    (WEBHOOK_EVENTS as readonly string[]).includes(value)
  );
}

/**
 * Validate + de-duplicate a caller-supplied event list. Returns the
 * cleaned list, or `null` if any entry is unknown (callers turn that
 * into a 400). An empty list is rejected as `null` too — an endpoint
 * subscribed to nothing is almost certainly a mistake.
 */
export function normalizeEvents(input: unknown): WebhookEvent[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const out: WebhookEvent[] = [];
  for (const entry of input) {
    if (!isWebhookEvent(entry)) return null;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}
