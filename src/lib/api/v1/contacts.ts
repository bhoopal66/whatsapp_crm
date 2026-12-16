// ============================================================
// Shared contact logic for the public API (v1) contact endpoints.
//
// Kept out of the route files so `GET/POST /api/v1/contacts` and
// `GET/PATCH /api/v1/contacts/{id}` share one serializer, one
// find-or-create (built on the same `findExistingContact` dedupe the
// webhook and send path use).
//
// Contact tags are retired (chat tags on conversations replaced them).
// `tags` stays on the wire, always `[]`, so a client that reads it keeps
// working; nothing here reads or writes the old tag tables any more.
// ============================================================

import { outwardMediaUrl } from '@/lib/api/v1/media-links';
import type { SupabaseClient } from '@supabase/supabase-js';

import { unavailable } from '@/lib/api/v1/respond';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import type { LeadSource } from '@/lib/leads/lead-source';
import { sanitizePhoneForMeta, isValidE164 } from '@/lib/whatsapp/phone-utils';

/** Row select for serialization. */
export const CONTACT_SELECT = '*';

export interface ApiContact {
  id: string;
  phone: string;
  name: string | null;
  email: string | null;
  company: string | null;
  avatar_url: string | null;
  /** Deprecated: contact tags are retired. Always empty. */
  tags: { id: string; name: string; color: string }[];
  /** When the customer asked not to be messaged; broadcasts skip them. */
  opted_out_at: string | null;
  /**
   * Where the contact came from (migration 249): ad, web_form,
   * broadcast, manual, import, compass, other; null when unknown.
   * Set at creation only (`POST` `lead_source`).
   */
  lead_source: string | null;
  created_at: string;
  updated_at: string;
}

/** Thrown by the helpers below; routes map `.status`/`.message`. */
export class ContactError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ContactError';
    this.status = status;
  }
}

/** Project a `contacts` row into the public contact shape. */
export function serializeContact(row: Record<string, unknown>): ApiContact {
  return {
    id: row.id as string,
    phone: row.phone as string,
    name: (row.name as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    company: (row.company as string | null) ?? null,
    avatar_url: (row.avatar_url as string | null) ?? null,
    tags: [],
    opted_out_at: (row.opted_out_at as string | null) ?? null,
    lead_source: (row.lead_source as string | null) ?? null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

/**
 * Resolve the audit `user_id` for API-created rows — the SINGLE source
 * of truth used by every public-API write (contacts, messages,
 * broadcasts, resolve-conversation), so the same key's writes are
 * always attributed to the same human. API callers have no logged-in
 * user, so — like the inbound webhook — we attribute writes to the
 * **WhatsApp config owner** (the webhook's own convention). Contacts
 * can be created before WhatsApp is connected, so we fall back to the
 * account owner when there's no config yet.
 */
export async function resolveAuditUserId(
  db: SupabaseClient,
  accountId: string
): Promise<string> {
  const { data: config } = await db
    .from('whatsapp_config')
    .select('user_id')
    .eq('account_id', accountId)
    // Not who scanned the number for automatic messages (443).
    .eq('automation_only', false)
    // Any channel's owner works as the audit user; prefer the primary
    // so the choice is stable. Two rows would otherwise make
    // maybeSingle() error and drop us to the fallback below.
    .order('is_primary', { ascending: false })
    .limit(1)
    .maybeSingle();
  const configOwner = config?.user_id as string | undefined;
  if (configOwner) return configOwner;

  const { data: account } = await db
    .from('accounts')
    .select('owner_user_id')
    .eq('id', accountId)
    .maybeSingle();
  const owner = account?.owner_user_id as string | undefined;
  if (!owner) {
    throw new ContactError('Account owner could not be resolved', 500);
  }
  return owner;
}

export interface ContactInput {
  phone: string;
  name?: string | null;
  email?: string | null;
  company?: string | null;
  /** Stored only when this call creates the contact (migration 249). */
  lead_source?: LeadSource | null;
}

/**
 * Find (by fuzzy phone match) or create a contact in `accountId`.
 * Returns the contact id and whether it was created, with the stored row
 * when it was (a re-read that fails must not lose it). Reuses the shared
 * `findExistingContact` dedupe + unique-violation race backstop so an
 * API-created contact is indistinguishable from a webhook-created one.
 */
export async function findOrCreateContact(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  input: ContactInput
): Promise<{ id: string; created: boolean; contact?: ApiContact }> {
  const sanitized = sanitizePhoneForMeta(input.phone);
  if (!isValidE164(sanitized)) {
    throw new ContactError(
      "'phone' must be a valid phone number in E.164 format (e.g. +14155550123)",
      400
    );
  }

  const existing = await findExistingContact(db, accountId, sanitized);
  if (existing) return { id: existing.id, created: false };

  const { data: created, error } = await db
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: auditUserId,
      phone: sanitized,
      name: input.name ?? sanitized,
      email: input.email ?? null,
      company: input.company ?? null,
      lead_source: input.lead_source ?? null,
    })
    .select(CONTACT_SELECT)
    .single();

  if (error || !created) {
    // Lost a race against a concurrent create — the unique index
    // rejected the duplicate. Re-resolve to the winner.
    if (isUniqueViolation(error)) {
      const raced = await findExistingContact(db, accountId, sanitized);
      if (raced) return { id: raced.id, created: false };
    }
    console.error('[api/v1/contacts] create error:', error);
    throw new ContactError('Failed to create contact', 500);
  }

  const contact = serializeContact(created as Record<string, unknown>);
  return { id: contact.id, created: true, contact };
}

/**
 * Fetch + serialize a single contact scoped to the account, or null when
 * there is none. A read that failed says nothing about the contact: 503.
 */
export async function getContactById(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<ApiContact | null> {
  const { data, error } = await db
    .from('contacts')
    .select(CONTACT_SELECT)
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) {
    // Not a uuid: no contact has that id.
    if (error.code === '22P02') return null;
    console.error('[api/v1/contacts] read error:', error);
    throw unavailable();
  }
  if (!data) return null;
  const contact = serializeContact(data as Record<string, unknown>);
  contact.avatar_url = await outwardMediaUrl(contact.avatar_url, accountId);
  return contact;
}
