// ============================================================
// /api/pbx/connection — the workspace's Yeastar PBX (migration 089)
//
//   GET — non-secret fields, which secrets are set, the webhook URL to
//         paste into Yeastar, mapped-extension and softphone counts, and
//         the Events card's facts (migration 104): the path of the
//         latest event, the latest backfill, and how many API tokens
//         the CRM holds (0 or 1: one cached token shared by everyone).
//   PUT — { label, edition, baseUrl, apiPath?, clientId?, clientSecret?,
//         sdkAccessId?, sdkAccessKey?, webhookSecret? }. Creates or
//         updates. An omitted secret keeps the stored one, and so does
//         an omitted clientId (the screen shows only its last 4
//         characters); null clears an SDK credential or the webhook
//         secret. Changing credentials or the address empties the token
//         caches and the backoff. Changing the address (origin or
//         apiPath) of an existing connection requires clientSecret again
//         (and both SDK credentials when any are stored), so a stored
//         secret is never sent to a new host. The stored secrets are
//         emptied before the address moves and the new ones written
//         after: a failure in between leaves the connection without a
//         secret (type it again), never a new address with an old one.
//
// Admin+. Secrets are written with the service role and never returned.
// ============================================================

import {
  isAllowedPbxBaseUrl,
  PBX_HOST_REFUSED,
} from '@/lib/pbx/base-url-guard';
import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  ownConnection,
  pbxServiceDb,
  pbxWebhookUrl,
  type OwnConnectionRow,
} from '@/lib/pbx/admin';
import { openCachedTokens } from '@/lib/pbx/token-cache';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';

const EDITIONS = ['cloud', 'software', 'appliance'] as const;
const SECRET_FIELDS = [
  ['sdkAccessId', 'sdk_access_id_enc'],
  ['sdkAccessKey', 'sdk_access_key_enc'],
  ['webhookSecret', 'webhook_secret_enc'],
] as const;

interface Input {
  label: string;
  edition: (typeof EDITIONS)[number];
  baseUrl: string;
  apiPath: string;
  clientId?: string;
  clientSecret?: string;
  sdkAccessId?: string | null;
  sdkAccessKey?: string | null;
  webhookSecret?: string | null;
}

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

function text(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.trim() && v.trim().length <= max
    ? v.trim()
    : null;
}

function parse(b: Record<string, unknown>): Input | string {
  const label = text(b.label, 100);
  if (!label) return 'label is required (at most 100 characters)';
  const edition = EDITIONS.find((e) => e === b.edition);
  if (!edition) return 'edition must be cloud, software or appliance';
  let url: URL;
  try {
    url = new URL(String(b.baseUrl ?? ''));
  } catch {
    return 'baseUrl must be a URL';
  }
  const httpsOnly = edition === 'cloud';
  if (url.protocol !== 'https:' && (httpsOnly || url.protocol !== 'http:')) {
    return httpsOnly
      ? 'baseUrl must be https:// for Yeastar Cloud'
      : 'baseUrl must be http:// or https://';
  }
  if (url.username || url.password) return 'baseUrl must not carry credentials';
  const apiPath =
    b.apiPath === undefined
      ? 'openapi/v1.0'
      : text(b.apiPath, 100)?.replace(/^\/+|(?<!\/)\/+$/g, '');
  if (!apiPath || !/^[A-Za-z0-9._/-]+$/.test(apiPath))
    return 'apiPath is invalid';
  const input: Input = { label, edition, baseUrl: url.origin, apiPath };
  if (b.clientId !== undefined) {
    const clientId = text(b.clientId, 200);
    if (!clientId) return 'clientId must be a non-empty string';
    input.clientId = clientId;
  }
  if (b.clientSecret !== undefined) {
    const s = text(b.clientSecret, 500);
    if (!s) return 'clientSecret must be a non-empty string';
    input.clientSecret = s;
  }
  for (const [field] of SECRET_FIELDS) {
    const v = b[field];
    if (v === undefined) continue;
    if (v === null) input[field] = null;
    else if (text(v, 500)) input[field] = text(v, 500);
    else return `${field} must be a non-empty string or null`;
  }
  return input;
}

async function describe(db: SupabaseClient, c: OwnConnectionRow, url: string) {
  const [{ data: s }, mapped, softphone] = await Promise.all([
    db
      .from('pbx_connection_secrets')
      .select(
        'client_secret_enc, sdk_access_id_enc, sdk_access_key_enc, webhook_secret_enc, token_cache_enc'
      )
      .eq('connection_id', c.id)
      .maybeSingle(),
    db
      .from('pbx_extensions')
      .select('id', { count: 'exact', head: true })
      .eq('connection_id', c.id)
      .not('user_id', 'is', null),
    db
      .from('pbx_extensions')
      .select('id', { count: 'exact', head: true })
      .eq('connection_id', c.id)
      .not('user_id', 'is', null)
      .eq('softphone_enabled', true),
  ]);
  const set = (k: string) =>
    Boolean((s as Record<string, unknown> | null)?.[k]);
  // Yeastar counts live access tokens (8 per API application); the CRM
  // keeps one, shared by every process and person (token-cache.ts).
  const cached = openCachedTokens(
    (s as { token_cache_enc?: string | null } | null)?.token_cache_enc ?? null
  );
  return {
    id: c.id,
    label: c.label,
    edition: c.edition,
    baseUrl: c.base_url,
    apiPath: c.api_path,
    clientIdLast4: c.client_id_last4,
    firmware: c.firmware,
    status: c.status,
    lastEventAt: c.last_event_at,
    lastEventVia: c.last_event_via,
    lastBackfillAt: c.last_backfill_at,
    lastBackfill: c.last_backfill,
    apiTokensHeld: cached && cached.accessTokenExpiresAt > Date.now() ? 1 : 0,
    lastError: c.last_error,
    updatedAt: c.updated_at,
    webhookUrl: pbxWebhookUrl(c.webhook_path_token, url),
    hasClientSecret: set('client_secret_enc'),
    hasSdkCredentials: set('sdk_access_id_enc') && set('sdk_access_key_enc'),
    hasWebhookSecret: set('webhook_secret_enc'),
    mappedExtensions: mapped.count ?? 0,
    softphoneUsers: softphone.count ?? 0,
  };
}

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const db = pbxServiceDb();
    const conn = await ownConnection(db, ctx.accountId);
    return NextResponse.json({
      connection: conn ? await describe(db, conn, request.url) : null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

function openOrNull(enc: unknown): string | null {
  try {
    return typeof enc === 'string' && enc ? decrypt(enc) : null;
  } catch {
    return null;
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = await request.json().catch(() => null);
    if (typeof body !== 'object' || body === null)
      return bad('Invalid JSON body');
    const input = parse(body as Record<string, unknown>);
    if (typeof input === 'string') return bad(input);
    // The server will call this address: never an internal one unless
    // the operator allowed it (base-url-guard.ts).
    if (!(await isAllowedPbxBaseUrl(input.baseUrl)))
      return bad(PBX_HOST_REFUSED);

    const db = pbxServiceDb();
    const existing = await ownConnection(db, ctx.accountId);
    const { data: stored, error: readError } = existing
      ? await db
          .from('pbx_connection_secrets')
          .select(
            'client_id_enc, client_secret_enc, sdk_access_id_enc, sdk_access_key_enc'
          )
          .eq('connection_id', existing.id)
          .maybeSingle()
      : { data: null, error: null };
    if (readError)
      throw new Error(`pbx secrets read failed: ${readError.message}`);
    const storedClientId = openOrNull(
      (stored as { client_id_enc?: string } | null)?.client_id_enc
    );
    const clientId = input.clientId ?? storedClientId;
    if (!clientId) return bad('clientId is required');
    if (
      !input.clientSecret &&
      !(stored as { client_secret_enc?: string } | null)?.client_secret_enc
    ) {
      return bad('clientSecret is required');
    }

    const moved =
      !existing ||
      existing.base_url !== input.baseUrl ||
      existing.api_path !== input.apiPath;
    // The stored secrets are decrypted and posted to whatever host this
    // row names, so moving the address must not carry them to the new host
    // unseen: an admin who points the PBX elsewhere has to type them again.
    if (existing && moved) {
      if (!input.clientSecret)
        return bad(
          'Re-enter the client secret when you change the PBX address'
        );
      const storedSdk = stored as {
        sdk_access_id_enc?: string | null;
        sdk_access_key_enc?: string | null;
      } | null;
      if (
        (storedSdk?.sdk_access_id_enc || storedSdk?.sdk_access_key_enc) &&
        (input.sdkAccessId === undefined || input.sdkAccessKey === undefined)
      ) {
        return bad(
          'Re-enter the SDK access ID and key when you change the PBX address'
        );
      }
    }
    const apiChanged =
      moved || input.clientSecret !== undefined || storedClientId !== clientId;
    const sdkChanged =
      moved ||
      input.sdkAccessId !== undefined ||
      input.sdkAccessKey !== undefined;

    // Before the address, and never put back: see the header.
    if (existing && moved) {
      const emptied = new Date().toISOString();
      const { error: emptyError } = await db
        .from('pbx_connection_secrets')
        .update({
          client_secret_enc: null,
          sdk_access_id_enc: null,
          sdk_access_key_enc: null,
          token_cache_enc: null,
          token_cache_updated_at: emptied,
          sdk_token_cache_enc: null,
          sdk_token_cache_updated_at: emptied,
          backoff_until: null,
          updated_at: emptied,
        })
        .eq('connection_id', existing.id);
      if (emptyError)
        throw new Error(`pbx secrets write failed: ${emptyError.message}`);
    }

    const fields = {
      label: input.label,
      edition: input.edition,
      base_url: input.baseUrl,
      api_path: input.apiPath,
      client_id_last4: clientId.slice(-4),
      ...(apiChanged ? { status: 'unknown', last_error: null } : {}),
    };
    const { data: saved, error } = existing
      ? await db
          .from('pbx_connections')
          .update(fields)
          .eq('id', existing.id)
          // `moved` was judged on this address: a save that did not
          // move it must not undo a move made since, which would pair
          // the new secret with the old address.
          .eq('base_url', existing.base_url)
          .eq('api_path', existing.api_path)
          .select('id')
          .maybeSingle()
      : await db
          .from('pbx_connections')
          .insert({
            ...fields,
            account_id: ctx.accountId,
            created_by: ctx.userId,
            webhook_path_token: randomBytes(32).toString('hex'),
          })
          .select('id')
          .single();
    if (error)
      throw new Error(`pbx_connections write failed: ${error.message}`);
    if (!saved) {
      return NextResponse.json(
        { error: 'The PBX address was changed meanwhile. Reload and retry.' },
        { status: 409 }
      );
    }
    const id = (saved as { id: string }).id;

    // A new stamp (not NULL) makes any in-flight token swap lose.
    const stamp = new Date().toISOString();
    const secrets: Record<string, string | null> = {
      connection_id: id,
      client_id_enc: encrypt(clientId),
      updated_at: stamp,
    };
    if (input.clientSecret)
      secrets.client_secret_enc = encrypt(input.clientSecret);
    for (const [field, column] of SECRET_FIELDS) {
      const v = input[field];
      if (v !== undefined) secrets[column] = v === null ? null : encrypt(v);
    }
    if (apiChanged) {
      Object.assign(secrets, {
        token_cache_enc: null,
        token_cache_updated_at: stamp,
        backoff_until: null,
      });
    }
    if (sdkChanged) {
      Object.assign(secrets, {
        sdk_token_cache_enc: null,
        sdk_token_cache_updated_at: stamp,
      });
    }
    const { error: secretsError } = await db
      .from('pbx_connection_secrets')
      .upsert(secrets, { onConflict: 'connection_id' });
    if (secretsError) {
      if (!existing) await db.from('pbx_connections').delete().eq('id', id);
      throw new Error(`pbx secrets write failed: ${secretsError.message}`);
    }

    const conn = await ownConnection(db, ctx.accountId);
    return NextResponse.json({
      connection: conn ? await describe(db, conn, request.url) : null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
