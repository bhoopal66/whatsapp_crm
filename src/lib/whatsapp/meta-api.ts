/**
 * Meta WhatsApp Cloud API helpers.
 *
 * Every function takes a single options object (named parameters) instead
 * of positional arguments. This was a deliberate choice after the same
 * swapped-args bug was found four times in a row with the positional form
 * (e.g. `(accessToken, phoneNumberId)` vs `(phoneNumberId, accessToken)`).
 * With named params, a typo surfaces immediately as a TypeScript error
 * instead of a runtime rejection from Meta.
 */

/**
 * Graph API version. Overridable so an operator can move to a newer
 * version without waiting on a release — Meta deprecates versions on a
 * ~2-year clock and a pinned constant is the thing that silently rots.
 */
const META_API_VERSION = process.env.META_API_VERSION || 'v23.0'
export const META_API_BASE = `https://graph.facebook.com/${META_API_VERSION}`

import { fetchPublicUrl, UnsafeUrlError } from '@/lib/webhooks/ssrf'
import { readCapped } from '@/lib/media/capped-body'

/**
 * Per-request ceiling, mirroring `WHAPI_TIMEOUT_MS` in the Whapi client.
 * Graph is usually fast, but a hung socket must not pin a route — the
 * inbound webhook has a 60s budget it shares with media mirroring.
 */
const META_TIMEOUT_MS = Number(process.env.META_TIMEOUT_MS || 30_000)

export interface MetaSendResult {
  messageId: string
}

export interface MetaPhoneInfo {
  id: string
  display_phone_number: string
  verified_name?: string
  quality_rating?: string
}

interface MetaErrorResponse {
  error?: {
    message?: string
    code?: number
    type?: string
    error_subcode?: number
    error_data?: { details?: string }
    error_user_title?: string
    error_user_msg?: string
  }
}

/**
 * A failed Graph call.
 *
 * Deliberately shaped like `WhapiError` — same `status` / `code` fields
 * and the same capability getters — so `lib/whatsapp/provider.ts` can
 * branch on a failure without knowing which gateway produced it.
 */
export class MetaError extends Error {
  readonly status: number
  readonly code: number | null
  readonly subcode: number | null
  readonly details: string | null

  constructor(
    message: string,
    status: number,
    code: number | null = null,
    subcode: number | null = null,
    details: string | null = null,
  ) {
    super(message)
    this.name = 'MetaError'
    this.status = status
    this.code = code
    this.subcode = subcode
    this.details = details
  }

  /**
   * True when the access token is missing, expired, or had its
   * permissions revoked. Meta reports all three as code 190 with a 401,
   * but a System User token that was rotated comes back as a 200-shaped
   * OAuthException too, hence checking both.
   */
  get isAuthError(): boolean {
    return this.status === 401 || this.code === 190 || this.code === 200
  }

  /**
   * True when the sending number itself cannot send: not registered with
   * the Cloud API (#133010), or its WhatsApp account is locked (#131031).
   */
  get isNumberUnavailable(): boolean {
    return this.code === 133010 || this.code === 131031
  }

  /** True when the WABA hit its messaging or template rate limit. */
  get isRateLimited(): boolean {
    return this.status === 429 || this.code === 4 || this.code === 80007
  }

  /**
   * True when the send was refused because the 24-hour customer service
   * window is closed — the single most important Meta-specific failure,
   * and the reason a marketing number can only open a conversation with
   * an approved template. Callers surface this as actionable advice
   * rather than a raw gateway string.
   */
  get isOutsideServiceWindow(): boolean {
    return this.code === 131047 || this.code === 131051
  }

  /** True when the recipient number is not a reachable WhatsApp user. */
  get isUndeliverable(): boolean {
    return this.code === 131026 || this.code === 131052
  }

  /** True when the template named in the send is unknown to Meta or unapproved. */
  get isTemplateError(): boolean {
    return this.code === 132000 || this.code === 132001 || this.code === 132015
  }

  /**
   * True when a template was not created because Meta already has one of
   * this name in this language (#100, subcode 2388024). Not 2388023: that
   * one is being deleted at Meta, and cannot be sent.
   */
  get isTemplateDuplicate(): boolean {
    return this.subcode === 2388024
  }

  /**
   * True when Meta refused the send for a missing parameter (#131008) —
   * in practice a template variable that resolved blank, which Meta
   * treats as absent. The send builder refuses blank body values first;
   * this names whatever still gets through (a header or button value).
   */
  get isMissingParameter(): boolean {
    return this.code === 131008
  }

  // ── Groups API (deal rooms, `meta-groups.ts`) ──────────────────────

  /**
   * #131020: the group has no participant besides our number yet. A
   * group can be written to only once someone joined — wait for the
   * `group_participants_add` webhook rather than retrying.
   */
  get isGroupNotReady(): boolean {
    return this.code === 131020
  }

  /** #131041: the group is unknown — deleted, or our number left it. */
  get isGroupUnknown(): boolean {
    return this.code === 131041
  }

  /** #131207: WhatsApp suspended the group; every operation fails until cleared. */
  get isGroupSuspended(): boolean {
    return this.code === 131207
  }

  /** #131208: too many group operations from this number — back off. */
  get isGroupRateLimited(): boolean {
    return this.code === 131208
  }

  /** #131211: the number already has the maximum of groups (10,000). */
  get isGroupCapReached(): boolean {
    return this.code === 131211
  }

  /**
   * #131214: group creation is disabled for a while because the WABA
   * sent too many marketing messages inside service windows lately.
   */
  get isGroupCreationBlocked(): boolean {
    return this.code === 131214
  }
}

export async function throwMetaError(response: Response, fallback: string): Promise<never> {
  let message = fallback
  let code: number | null = null
  let subcode: number | null = null
  let details: string | null = null
  try {
    const data = (await response.json()) as MetaErrorResponse
    if (data.error?.message) message = data.error.message
    if (typeof data.error?.code === 'number') code = data.error.code
    if (typeof data.error?.error_subcode === 'number') subcode = data.error.error_subcode
    if (data.error?.error_data?.details) details = data.error.error_data.details
    // A refused template says "Invalid parameter" in `message` and what is
    // wrong with it only here.
    const why = [data.error?.error_user_title, data.error?.error_user_msg]
      .map((s) => (typeof s === 'string' ? s.trim() : ''))
      .filter(Boolean)
      .join(': ')
    if (why && !message.includes(why)) message = `${message} (${why})`
  } catch {
    // response body wasn't JSON — keep the fallback
  }
  throw new MetaError(message, response.status, code, subcode, details)
}

/** Meta's object ids (phone number, WABA, app, template) are digits. */
export function isMetaGraphId(id: unknown): id is string {
  return typeof id === 'string' && /^\d{1,30}$/.test(id)
}

/**
 * Whether `url` is an https URL on graph.facebook.com whose path has no
 * dot segments, written or encoded: an id that slipped in as `../me`
 * would aim the workspace's token at another Graph endpoint.
 *
 * The other half of that rule is at every URL built in this file and in
 * `meta-groups.ts`: an id goes into a path as `encodeURIComponent(id)`,
 * one segment that cannot bring a `/`, `?` or `#` of its own. A real id
 * is digits and stays as it is; an encoded slash is refused here, so
 * such an id sends nothing. That holds whatever the caller checked
 * (the settings route checks `isMetaGraphId` first, for its message).
 * `meta-api.guard.test.ts` reads both files for a path id written
 * without it (code scanning #1).
 */
export function isGraphApiUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.host !== 'graph.facebook.com') return false
  if (parsed.username || parsed.password) return false
  // Judged on the text as written: the URL parser has already resolved
  // `..` by the time `pathname` can be read.
  const rawPath = url.slice(url.indexOf('graph.facebook.com') + 'graph.facebook.com'.length).split(/[?#]/)[0]
  return !/(^|\/)(\.|%2e){1,2}(\/|$)/i.test(rawPath) && !/%2f|%5c|\\/i.test(rawPath)
}

/**
 * `fetch` with a deadline. Every Graph call in this module goes through
 * it so one unresponsive upstream cannot hold a serverless invocation
 * open until the platform kills it mid-write.
 */
export async function metaFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!isGraphApiUrl(url)) {
    // Every caller builds a Graph URL or follows Graph's own paging link;
    // anything else would carry the workspace's token somewhere else.
    throw new MetaError('Refused a request outside the Meta Graph API.', 400)
  }
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(META_TIMEOUT_MS) })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new MetaError(
        `Meta Graph API did not respond within ${META_TIMEOUT_MS}ms.`,
        504,
      )
    }
    throw err
  }
}

// ============================================================
// Phone number / account
// ============================================================

export interface LookupPhoneNumberArgs {
  phoneNumberId: string
  accessToken: string
}

/**
 * Look a Meta phone number ID up by fetching its public metadata
 * (display_phone_number, verified_name, quality_rating). A read, not an
 * authorization check (named so, since code scanning treats a call named
 * "verify…" as one and every input check before it as its guard).
 */
export async function lookupPhoneNumber(
  args: LookupPhoneNumberArgs
): Promise<MetaPhoneInfo> {
  const { phoneNumberId, accessToken } = args
  const url = `${META_API_BASE}/${encodeURIComponent(phoneNumberId)}?fields=id,display_phone_number,verified_name,quality_rating`
  const response = await metaFetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  return response.json()
}

// ============================================================
// Cloud API registration (subscription for inbound webhooks)
// ============================================================
//
// Saving a phone_number_id + access_token to whatsapp_config is NOT
// enough to receive inbound events from Meta. Two extra calls are
// required:
//
//   POST /{phone_number_id}/register
//     Subscribes the number for THIS app's webhook. Requires a
//     6-digit 2FA PIN the user previously set in Meta WhatsApp
//     Manager → Two-step verification. Without /register, inbound
//     events are routed to whichever app last claimed the number
//     (often the one that did Embedded Signup) — so a second user
//     adding a second number under the same WABA silently loses
//     every inbound message.
//
//   POST /{waba_id}/subscribed_apps
//     Subscribes the WABA itself to this app. Required exactly
//     once per WABA, but idempotent so calling on every save is
//     safe and cheap.
//
// Both calls are no-ops when already done — Meta returns success +
// the helpers below treat that as success.

export interface RegisterPhoneNumberArgs {
  phoneNumberId: string
  accessToken: string
  /**
   * 6-digit PIN the user set in Meta WhatsApp Manager →
   * Two-step verification. If 2FA is not enabled on the number,
   * Meta rejects /register with a clear error and the user is
   * pointed at the right setting in the UI.
   */
  pin: string
}

export interface RegisterPhoneNumberResult {
  success: boolean
  /**
   * True when Meta indicated the number was already registered to
   * THIS app — same outcome as a fresh registration from the
   * caller's POV, surfaced separately for logging clarity.
   */
  alreadyRegistered: boolean
}

/**
 * Register a phone number for inbound webhook events.
 *
 * Errors that should be surfaced verbatim to the user:
 *   * Missing / wrong PIN  → "Two-step verification PIN required..."
 *   * No 2FA enabled       → "Two-factor authentication is not on..."
 *   * Number on other app  → "Number is registered to another app..."
 */
export async function registerPhoneNumber(
  args: RegisterPhoneNumberArgs
): Promise<RegisterPhoneNumberResult> {
  const { phoneNumberId, accessToken, pin } = args
  const url = `${META_API_BASE}/${encodeURIComponent(phoneNumberId)}/register`
  const response = await metaFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
  })

  if (response.ok) {
    return { success: true, alreadyRegistered: false }
  }

  // Meta returns an error envelope with a code. Code 133005 + the
  // text "already registered" appears when the number is already
  // subscribed to this app — that's success from the caller's
  // perspective, surface it as such.
  let data: { error?: { message?: string; code?: number; error_subcode?: number } } = {}
  try {
    data = await response.json()
  } catch {
    /* keep empty */
  }
  const message = data.error?.message ?? `Meta API error: ${response.status}`
  if (/already.{0,200}registered/i.test(message)) {
    return { success: true, alreadyRegistered: true }
  }
  throw new Error(message)
}

export interface SubscribeWabaToAppArgs {
  wabaId: string
  accessToken: string
}

/**
 * Subscribe the WABA to this Meta app's webhook. Idempotent — Meta
 * returns success even when the subscription already exists.
 */
export async function subscribeWabaToApp(
  args: SubscribeWabaToAppArgs
): Promise<void> {
  const { wabaId, accessToken } = args
  const url = `${META_API_BASE}/${encodeURIComponent(wabaId)}/subscribed_apps`
  const response = await metaFetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

export interface GetSubscribedAppsArgs {
  wabaId: string
  accessToken: string
}

export interface SubscribedApp {
  whatsapp_business_api_data?: {
    id?: string
    name?: string
    link?: string
  }
}

/**
 * Diagnostic — fetch the list of apps currently subscribed to this
 * WABA. The UI uses this to confirm OUR app is in the list when
 * the user clicks Verify Registration.
 */
export async function getSubscribedApps(
  args: GetSubscribedAppsArgs
): Promise<SubscribedApp[]> {
  const { wabaId, accessToken } = args
  const url = `${META_API_BASE}/${encodeURIComponent(wabaId)}/subscribed_apps`
  const response = await metaFetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as { data?: SubscribedApp[] }
  return data.data ?? []
}

export interface ListWabaPhoneNumbersArgs {
  wabaId: string
  accessToken: string
}

export interface WabaPhoneNumber {
  id: string
  display_phone_number?: string
  verified_name?: string
}

/**
 * Every phone number registered under a WABA, following Meta's cursor
 * pagination. The connect route uses it to prove a (phone number id,
 * WABA id) pair belongs together BEFORE subscribing the WABA to this
 * app: a mistyped WABA id would otherwise be subscribed, nothing ever
 * unsubscribes it, and its numbers' webhooks land here as dropped noise.
 */
export async function listWabaPhoneNumbers(
  args: ListWabaPhoneNumbersArgs
): Promise<WabaPhoneNumber[]> {
  const { wabaId, accessToken } = args
  let url: string | null =
    `${META_API_BASE}/${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name&limit=100`
  const out: WabaPhoneNumber[] = []
  // Bounded so a pathological `next` loop can't spin forever.
  for (let page = 0; url && page < 20; page++) {
    const response = await metaFetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) {
      await throwMetaError(response, `Meta API error: ${response.status}`)
    }
    const data = (await response.json()) as {
      data?: WabaPhoneNumber[]
      paging?: { next?: string }
    }
    out.push(...(data.data ?? []))
    url = data.paging?.next ?? null
  }
  return out
}

// ============================================================
// Sending
// ============================================================

export interface SendTextMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  text: string
  /** Meta's message_id of the message being replied to. Adds a `context` field
   *  so WhatsApp renders the new message as a reply with a quote preview. */
  contextMessageId?: string
}

/**
 * Send a free-form WhatsApp text message.
 * Only works inside the 24-hour customer service window.
 */
export async function sendTextMessage(
  args: SendTextMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, text, contextMessageId } = args
  const url = `${META_API_BASE}/${encodeURIComponent(phoneNumberId)}/messages`
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { body: text },
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }
  const response = await metaFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const
export type MediaKind = (typeof MEDIA_KINDS)[number]

/**
 * The body's media field, named by the kind: one of four fixed keys,
 * never a key taken from the request (`kind` is checked, but a computed
 * key would still name whatever reached it).
 */
function mediaPart(kind: MediaKind, media: Record<string, unknown>): Record<string, unknown> {
  switch (kind) {
    case 'image':
      return { image: media }
    case 'video':
      return { video: media }
    case 'document':
      return { document: media }
    case 'audio':
      return { audio: media }
    default: {
      const never: never = kind
      throw new MetaError(`Unsupported media kind: ${String(never)}`, 400)
    }
  }
}

export interface SendMediaMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  kind: MediaKind
  /** Public URL Meta fetches at send time. */
  link: string
  /** Optional caption — Meta caps at 1024 chars. Documents + images + videos accept it; audio does NOT. */
  caption?: string
  /** Document-only. Shown in the recipient's chat as the file name. Ignored for image/video/audio. */
  filename?: string
  contextMessageId?: string
}

/**
 * Send an image, video, document, or audio (voice note) via a public URL.
 *
 * Used by the Flows engine's `send_media` node and the inbox composer's
 * agent-initiated media sends. Mirrors `sendTextMessage` — single fetch,
 * throws on non-2xx, returns Meta's message id.
 *
 * Audio is special-cased: Meta rejects `caption` and `filename` on audio
 * messages, so we send `{ link }` only. WhatsApp auto-renders an
 * OGG/Opus file as a playable voice note (waveform) rather than a file
 * attachment.
 */
export async function sendMediaMessage(
  args: SendMediaMessageArgs,
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, kind, link, caption, filename, contextMessageId } = args
  if (!link) throw new Error('sendMediaMessage requires a link.')
  const url = `${META_API_BASE}/${encodeURIComponent(phoneNumberId)}/messages`

  // Audio accepts neither caption nor filename per Meta's spec — adding
  // either yields a 400. image/video/document accept a caption; only
  // document accepts a filename.
  // A runtime check too: `kind` becomes a key of the body Meta gets.
  if (!(MEDIA_KINDS as readonly string[]).includes(kind)) {
    throw new MetaError(`Unsupported media kind.`, 400)
  }
  const media: Record<string, unknown> = { link }
  if (caption && kind !== 'audio') media.caption = caption
  if (kind === 'document' && filename) media.filename = filename

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: kind,
    ...mediaPart(kind, media),
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const response = await metaFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

import type { MessageTemplate } from '@/types'
import {
  buildSendComponents,
  type SendTimeParams,
} from './template-send-builder'

export interface SendTemplateMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  templateName: string
  language?: string
  /**
   * Legacy body-only params. Kept for backward compat with callers
   * that haven't migrated to the structured `template` + `messageParams`
   * pair below. New callers should pass `template` so media headers
   * and URL buttons land on the send.
   */
  params?: string[]
  /**
   * The template row from message_templates. When provided, the helper
   * builds the full components array (header + body + buttons) via
   * buildSendComponents — that's the only way image/video/document
   * headers and URL-with-variable buttons actually reach the recipient.
   */
  template?: MessageTemplate
  /**
   * Structured per-send values. Body variables go in `body`; header
   * text variables in `headerText`; media overrides in
   * `headerMediaUrl` / `headerMediaId`; URL/COPY_CODE button values
   * in `buttonParams` keyed by index.
   */
  messageParams?: SendTimeParams
  /** Meta's message_id of the message being replied to. */
  contextMessageId?: string
}

/**
 * Send a pre-approved WhatsApp message template. Required outside
 * the 24-hour window and for any first-touch messaging.
 *
 * Caller paths:
 *   - Legacy: pass `params: string[]` (body only). Same behaviour as
 *     before this helper learned about media + buttons.
 *   - Structured: pass `template` (and optionally `messageParams`).
 *     The full components array is built from the row so media
 *     headers + URL buttons land correctly.
 */
export async function sendTemplateMessage(
  args: SendTemplateMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    templateName,
    language = 'en_US',
    params,
    template,
    messageParams,
    contextMessageId,
  } = args
  const url = `${META_API_BASE}/${encodeURIComponent(phoneNumberId)}/messages`

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: language },
  }

  if (template) {
    const components = buildSendComponents(template, {
      // Legacy callers pass body values in `params`; fold them into
      // `messageParams.body` so the new path covers them too.
      body: messageParams?.body ?? params,
      headerText: messageParams?.headerText,
      headerMediaUrl: messageParams?.headerMediaUrl,
      headerMediaId: messageParams?.headerMediaId,
      buttonParams: messageParams?.buttonParams,
    })
    if (components.length > 0) {
      templatePayload.components = components
    }
  } else if (params && params.length > 0) {
    // Legacy body-only path — no template row available.
    templatePayload.components = [
      {
        type: 'body',
        parameters: params.map((p) => ({ type: 'text', text: String(p) })),
      },
    ]
  }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: templatePayload,
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }

  const response = await metaFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Resumable Upload (media handles for template headers)
// ============================================================
//
// Creating a message template with a media HEADER (image/video/
// document) requires an `example.header_handle` — Meta does NOT accept
// a plain public URL at creation time. The handle comes from the
// two-step Resumable Upload API, which is keyed on the Meta APP id (not
// the phone number / WABA):
//
//   1. POST /{app_id}/uploads?file_name&file_length&file_type&access_token
//        → { id: "upload:<session>" }
//   2. POST /{id}  (Authorization: OAuth <token>, file_offset: 0, raw bytes)
//        → { h: "<handle>" }
//
// See https://developers.facebook.com/docs/graph-api/guides/upload

export interface UploadResumableMediaArgs {
  /** Meta App id (env META_APP_ID) — resumable upload is app-scoped. */
  appId: string
  accessToken: string
  fileName: string
  mimeType: string
  bytes: Uint8Array
}

/**
 * Upload a file via the Resumable Upload API and return the media
 * handle to use as `example.header_handle` when creating/editing a
 * template with a media header.
 */
export async function uploadResumableMedia(
  args: UploadResumableMediaArgs,
): Promise<{ handle: string }> {
  const { appId, accessToken, fileName, mimeType, bytes } = args

  // Step 1 — open an upload session.
  const startParams = new URLSearchParams({
    file_name: fileName,
    file_length: String(bytes.byteLength),
    file_type: mimeType,
    access_token: accessToken,
  })
  const startRes = await metaFetch(
    `${META_API_BASE}/${encodeURIComponent(appId)}/uploads?${startParams.toString()}`,
    { method: 'POST' },
  )
  if (!startRes.ok) {
    await throwMetaError(startRes, `Resumable upload start failed: ${startRes.status}`)
  }
  const startData = (await startRes.json()) as { id?: string }
  if (!startData.id) {
    throw new Error('Resumable upload did not return a session id.')
  }

  // Step 2 — upload the bytes. Note the `OAuth` auth scheme (not Bearer)
  // and the file_offset header, both required by this endpoint.
  // `startData.id` is Meta's own answer (`upload:<session>`, which may
  // carry a query of its own), not a caller's id, so it is the one path
  // id not encoded; metaFetch still refuses anything but a Graph URL.
  const uploadRes = await metaFetch(`${META_API_BASE}/${startData.id}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${accessToken}`,
      file_offset: '0',
    },
    // Uint8Array is a valid BodyInit at runtime; cast around the
    // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
    body: bytes as unknown as BodyInit,
  })
  if (!uploadRes.ok) {
    await throwMetaError(uploadRes, `Resumable upload failed: ${uploadRes.status}`)
  }
  const uploadData = (await uploadRes.json()) as { h?: string }
  if (!uploadData.h) {
    throw new Error('Resumable upload did not return a file handle.')
  }
  return { handle: uploadData.h }
}

// ============================================================
// Template submission (Business Management API)
// ============================================================

import type { MetaTemplateSubmitPayload } from './template-components'

export interface SubmitMessageTemplateArgs {
  wabaId: string
  accessToken: string
  payload: MetaTemplateSubmitPayload
}

export interface SubmitMessageTemplateResult {
  id: string
  status: string
  category?: string
}

/**
 * Submit a message template to Meta for approval.
 *
 * Returns Meta's assigned template id + initial status (typically
 * PENDING). Caller persists `id` as `meta_template_id` so the
 * upcoming edit/delete flows can scope to this exact template (and
 * language variant) via `hsm_id`, rather than nuking every variant
 * with the same name.
 *
 * 429s from Meta (rate limit: 100 creates/hour/WABA) surface as a
 * regular `Error('Meta API error: 429')`. The route handler
 * distinguishes 429 and shows a more actionable toast.
 */
export async function submitMessageTemplate(
  args: SubmitMessageTemplateArgs
): Promise<SubmitMessageTemplateResult> {
  const { wabaId, accessToken, payload } = args
  const url = `${META_API_BASE}/${encodeURIComponent(wabaId)}/message_templates`
  const response = await metaFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  if (!data?.id) {
    throw new Error('Meta accepted the template but returned no id.')
  }
  return {
    id: String(data.id),
    status: typeof data.status === 'string' ? data.status : 'PENDING',
    category: typeof data.category === 'string' ? data.category : undefined,
  }
}

export interface ListMessageTemplatesArgs {
  wabaId: string
  accessToken: string
}

/** One template as Meta's Business Management API describes it. */
export interface MetaTemplateRecord {
  id: string
  name: string
  language: string
  status: string
  category: string
  components: MetaTemplateComponent[]
  quality_score?: { score?: string } | null
}

export interface MetaTemplateComponent {
  type: string
  format?: string
  text?: string
  buttons?: {
    type: string
    text: string
    url?: string
    phone_number?: string
    example?: string[]
  }[]
  example?: {
    header_text?: string[]
    header_handle?: string[]
    body_text?: string[][]
  }
}

/**
 * Every template registered on the WABA, following Meta's cursor
 * pagination to the end. This is the registry a template built in Meta
 * Business Manager lives in; without reading it, the CRM only ever
 * knew about templates it had submitted itself.
 *
 * `complete` is false when the list may be short: the page bound was
 * reached, or an answer had no `data`. A template missing from such a
 * list is not evidence that Meta no longer has it.
 */
export async function listMessageTemplates(
  args: ListMessageTemplatesArgs
): Promise<{ templates: MetaTemplateRecord[]; complete: boolean }> {
  const { wabaId, accessToken } = args
  const fields = 'id,name,language,status,category,components,quality_score'
  let url: string | null =
    `${META_API_BASE}/${encodeURIComponent(wabaId)}/message_templates?fields=${fields}&limit=100`
  const templates: MetaTemplateRecord[] = []
  let complete = true
  // Bounded so a pathological `next` loop can't spin forever.
  for (let page = 0; url && page < 50; page++) {
    const response = await metaFetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) {
      await throwMetaError(response, `Meta API error: ${response.status}`)
    }
    const data = (await response.json()) as {
      data?: MetaTemplateRecord[]
      paging?: { next?: string }
    }
    if (Array.isArray(data.data)) templates.push(...data.data)
    else complete = false
    url = data.paging?.next ?? null
  }
  return { templates, complete: complete && url === null }
}

export interface EditMessageTemplateArgs {
  /** Meta's template id (stored locally as `meta_template_id`). */
  metaTemplateId: string
  accessToken: string
  /** Send the full components array — Meta replaces, not patches. */
  components: MetaTemplateSubmitPayload['components']
  /** Optional — only certain category transitions are allowed by Meta. */
  category?: MetaTemplateSubmitPayload['category']
}

export interface EditMessageTemplateResult {
  success: boolean
}

/**
 * Edit an existing (APPROVED or REJECTED) message template.
 *
 * Meta caps edits at 10 per 30 days (and 1 per 24h for APPROVED
 * templates). Every edit re-triggers review, so the status flips
 * back to PENDING until Meta approves the new components.
 *
 * Note: PENDING / DISABLED / IN_APPEAL templates cannot be edited
 * — the route handler enforces that before calling here.
 */
export async function editMessageTemplate(
  args: EditMessageTemplateArgs
): Promise<EditMessageTemplateResult> {
  const { metaTemplateId, accessToken, components, category } = args
  const body: Record<string, unknown> = { components }
  if (category) body.category = category
  const response = await metaFetch(`${META_API_BASE}/${encodeURIComponent(metaTemplateId)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json().catch(() => ({}))
  return { success: data?.success !== false }
}

export interface DeleteMessageTemplateArgs {
  wabaId: string
  accessToken: string
  name: string
  /**
   * Without `hsm_id`, Meta deletes EVERY language variant of the
   * template with this `name`. Pass the row's `meta_template_id`
   * to scope to a single variant.
   */
  metaTemplateId?: string
}

/**
 * Delete a message template on Meta. Pass `metaTemplateId` to scope
 * to a single language variant — otherwise Meta nukes every variant
 * sharing the same `name`.
 */
export async function deleteMessageTemplate(
  args: DeleteMessageTemplateArgs
): Promise<void> {
  const { wabaId, accessToken, name, metaTemplateId } = args
  const params = new URLSearchParams({ name })
  if (metaTemplateId) params.set('hsm_id', metaTemplateId)
  const url = `${META_API_BASE}/${encodeURIComponent(wabaId)}/message_templates?${params.toString()}`
  const response = await metaFetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  // Treat a 404 as a no-op — the template is already gone on Meta's
  // side, and we still want the local row removed.
  if (response.status === 404) return
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

// ============================================================
// Reactions
// ============================================================

export interface SendReactionMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** Meta's message_id of the message being reacted to. */
  targetMessageId: string
  /** Single emoji, or empty string to remove an existing reaction. */
  emoji: string
}

/**
 * Send a reaction (or removal) to a previously-exchanged message.
 * Empty `emoji` removes the reaction per Meta's spec.
 */
export async function sendReactionMessage(
  args: SendReactionMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, targetMessageId, emoji } = args
  const url = `${META_API_BASE}/${encodeURIComponent(phoneNumberId)}/messages`
  const response = await metaFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'reaction',
      reaction: { message_id: targetMessageId, emoji },
    }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Interactive (button replies + list messages)
// ============================================================
//
// Meta's two flavours of interactive message — used by the Flows
// engine to drive scripted chatbot menus. Caller passes plain
// JS values; helpers shape the Meta payload and enforce Meta's
// limits BEFORE the network call so the failure mode is a
// developer-facing error rather than a customer-facing one.

/**
 * Meta limits for interactive messages, hard-coded so violations
 * fail at build/save time rather than as a 400 from the Meta API
 * mid-conversation. See:
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages
 */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const

export interface InteractiveButton {
  /** Stable id sent back in the webhook when tapped (≤ 256 chars). */
  id: string
  /** Visible label (≤ 20 chars per Meta). */
  title: string
}

export interface SendInteractiveButtonsArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** The body text — what the customer reads above the buttons. */
  bodyText: string
  /** Optional plain-text header (≤ 60 chars). */
  headerText?: string
  /** Optional grey footer line under the buttons (≤ 60 chars). */
  footerText?: string
  /** 1–3 buttons. Validated against Meta's limits before sending. */
  buttons: InteractiveButton[]
  /** Meta's message_id of the message being replied to (quote preview). */
  contextMessageId?: string
}

/**
 * Send an interactive message with up to 3 inline reply buttons. The
 * customer taps one and Meta delivers a webhook with
 * `messages[0].interactive.button_reply.id` set to the matching button.id.
 *
 * Validation throws BEFORE the network call so misconfigured flows
 * fail at save time, not during a live conversation.
 */
export async function sendInteractiveButtons(
  args: SendInteractiveButtonsArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, headerText, footerText, buttons, contextMessageId,
  } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (buttons.length < 1 || buttons.length > INTERACTIVE_LIMITS.maxButtons) {
    throw new Error(
      `Interactive button message requires 1-${INTERACTIVE_LIMITS.maxButtons} buttons (got ${buttons.length}).`
    )
  }
  const seenButtonIds = new Set<string>()
  for (const btn of buttons) {
    if (!btn.id) throw new Error('Interactive button missing id.')
    // Duplicate button ids make the tapped-button webhook ambiguous —
    // Meta rejects them, and the pre-flight validator (interactive.ts)
    // rejects them too, so guard here to keep the two paths in step.
    if (seenButtonIds.has(btn.id)) {
      throw new Error(`Interactive message has duplicate button id "${btn.id}".`)
    }
    seenButtonIds.add(btn.id)
    if (!btn.title) throw new Error(`Interactive button "${btn.id}" missing title.`)
    if (btn.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      throw new Error(
        `Interactive button title "${btn.title}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
      )
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'button',
    body: { text: bodyText },
    action: {
      buttons: buttons.map((b) => ({
        type: 'reply',
        reply: { id: b.id, title: b.title },
      })),
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${encodeURIComponent(phoneNumberId)}/messages`
  const response = await metaFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface InteractiveListRow {
  /** Stable id sent back in the webhook when tapped (≤ 200 chars). */
  id: string
  /** Visible row title (≤ 24 chars per Meta). */
  title: string
  /** Optional secondary line shown under the title (≤ 72 chars). */
  description?: string
}

export interface InteractiveListSection {
  /** Optional section header shown above its rows. */
  title?: string
  rows: InteractiveListRow[]
}

export interface SendInteractiveListArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  /** Label of the tap-to-expand button on the message bubble. */
  buttonLabel: string
  headerText?: string
  footerText?: string
  /**
   * 1–10 rows TOTAL across all sections. Meta caps the *total*, not
   * per-section. Validation enforces this before send.
   */
  sections: InteractiveListSection[]
  contextMessageId?: string
}

/**
 * Send an interactive message with a tap-to-expand list of selectable
 * rows. Use when there are more options than the 3-button limit allows.
 * Webhook arrives with `messages[0].interactive.list_reply.id` set to
 * the matching row.id.
 */
export async function sendInteractiveList(
  args: SendInteractiveListArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, buttonLabel, headerText, footerText, sections, contextMessageId,
  } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (!buttonLabel) throw new Error('Interactive list requires a buttonLabel.')
  if (buttonLabel.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      `Interactive list buttonLabel "${buttonLabel}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
    )
  }
  if (sections.length < 1 || sections.length > INTERACTIVE_LIMITS.maxListSections) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListSections} sections (got ${sections.length}).`
    )
  }
  const totalRows = sections.reduce((sum, s) => sum + s.rows.length, 0)
  if (totalRows < 1 || totalRows > INTERACTIVE_LIMITS.maxListRowsTotal) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListRowsTotal} rows total across all sections (got ${totalRows}).`
    )
  }
  const seenIds = new Set<string>()
  for (const section of sections) {
    for (const row of section.rows) {
      if (!row.id) throw new Error('Interactive list row missing id.')
      if (seenIds.has(row.id)) {
        throw new Error(`Interactive list has duplicate row id "${row.id}".`)
      }
      seenIds.add(row.id)
      if (!row.title) throw new Error(`Interactive list row "${row.id}" missing title.`)
      if (row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength) {
        throw new Error(
          `Interactive list row title "${row.title}" exceeds ${INTERACTIVE_LIMITS.listRowTitleMaxLength} chars.`
        )
      }
      if (
        row.description &&
        row.description.length > INTERACTIVE_LIMITS.listRowDescriptionMaxLength
      ) {
        throw new Error(
          `Interactive list row description for "${row.id}" exceeds ${INTERACTIVE_LIMITS.listRowDescriptionMaxLength} chars.`
        )
      }
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'list',
    body: { text: bodyText },
    action: {
      button: buttonLabel,
      sections: sections.map((s) => ({
        ...(s.title ? { title: s.title } : {}),
        rows: s.rows.map((r) => ({
          id: r.id,
          title: r.title,
          ...(r.description ? { description: r.description } : {}),
        })),
      })),
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${encodeURIComponent(phoneNumberId)}/messages`
  const response = await metaFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

function validateInteractiveBody(bodyText: string): void {
  if (!bodyText) throw new Error('Interactive message requires bodyText.')
  if (bodyText.length > INTERACTIVE_LIMITS.bodyMaxLength) {
    throw new Error(
      `Interactive bodyText exceeds ${INTERACTIVE_LIMITS.bodyMaxLength} chars.`
    )
  }
}

function validateInteractiveHeaderFooter(
  headerText: string | undefined,
  footerText: string | undefined,
): void {
  if (headerText && headerText.length > INTERACTIVE_LIMITS.headerTextMaxLength) {
    throw new Error(
      `Interactive headerText exceeds ${INTERACTIVE_LIMITS.headerTextMaxLength} chars.`
    )
  }
  if (footerText && footerText.length > INTERACTIVE_LIMITS.footerMaxLength) {
    throw new Error(
      `Interactive footerText exceeds ${INTERACTIVE_LIMITS.footerMaxLength} chars.`
    )
  }
}

// ============================================================
// Media
// ============================================================

export interface GetMediaUrlArgs {
  mediaId: string
  accessToken: string
}

/**
 * Resolve a media ID to Meta's (short-lived, authenticated) CDN URL
 * plus the MIME type. Step one of the media-proxy flow.
 *
 * `fileSize` is Meta's `file_size` (bytes) and is what lets the
 * inbound mirror (issue #466) reject a file the `chat-media` bucket
 * would refuse WITHOUT downloading it first — a 90 MB document costs
 * nothing to skip here and a full transfer to skip after the fact.
 * Null when Meta omits the field or sends something non-numeric.
 */
export async function getMediaUrl(
  args: GetMediaUrlArgs
): Promise<{ url: string; mimeType: string; fileSize: number | null }> {
  const { mediaId, accessToken } = args
  const response = await metaFetch(`${META_API_BASE}/${encodeURIComponent(mediaId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Media fetch failed: ${response.status}`)
  }
  const data = await response.json()
  if (!data.url) throw new Error('Media URL not found in Meta response')
  // Meta documents file_size as a number but has been observed sending
  // it as a numeric string; Number() handles both and NaN-guards junk.
  const size = Number(data.file_size)
  return {
    url: data.url,
    mimeType: data.mime_type || 'application/octet-stream',
    fileSize: Number.isFinite(size) && size >= 0 ? size : null,
  }
}

export interface DownloadMediaArgs {
  downloadUrl: string
  accessToken: string
  /** Past this many bytes the body is left unread (`BodyTooLargeError`). */
  maxBytes: number
  /** Replaces the default timeout, for a body that is streamed on. */
  signal?: AbortSignal
}

/**
 * True for an https URL on Meta's media host (`lookaside.fbsbx.com`,
 * which is what `getMediaUrl` returns) — the only place the access
 * token may be presented by the download path.
 *
 * Deliberately NOT `graph.facebook.com`: a forwarded message's
 * `media_url` is sender-controlled, and a token-bearing GET against the
 * Graph API whose response is then re-hosted publicly would let an
 * agent read WABA / phone-number data out through the bucket.
 */
export function isMetaMediaHost(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return host === 'fbsbx.com' || host.endsWith('.fbsbx.com')
}

/**
 * Ask for the bytes behind a media URL obtained from getMediaUrl; the
 * body is unread and must be read through a cap. Step two of the media-proxy flow.
 *
 * `downloadUrl` is not always Meta-issued — forwarding re-hosts a
 * message's stored `media_url`, which a sender controls — so the token
 * goes only to a Meta host (`isMetaMediaHost`). Anything else is fetched
 * without credentials, behind the SSRF guard, redirects re-checked.
 */
export async function openMedia(args: DownloadMediaArgs): Promise<Response> {
  const { downloadUrl, accessToken, maxBytes } = args
  let response: Response
  try {
    response = await fetchPublicUrl(
      downloadUrl,
      { signal: args.signal ?? AbortSignal.timeout(META_TIMEOUT_MS) },
      {
        maxDecodedBytes: maxBytes,
        isTrusted: isMetaMediaHost,
        trustedHeaders: { Authorization: `Bearer ${accessToken}` },
      },
    )
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      throw new MetaError(`Media download refused: ${err.message}`, 400)
    }
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new MetaError(
        `Meta media download did not respond within ${META_TIMEOUT_MS}ms.`,
        504,
      )
    }
    throw err
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Media download failed: ${response.status}`)
  }
  return response
}

/** The bytes behind a media URL, at most `maxBytes` of them. */
export async function downloadMedia(
  args: DownloadMediaArgs
): Promise<{ buffer: Buffer; contentType: string }> {
  const response = await openMedia(args)
  const contentType =
    response.headers.get('content-type') || 'application/octet-stream'
  return { buffer: await readCapped(response, args.maxBytes), contentType }
}
