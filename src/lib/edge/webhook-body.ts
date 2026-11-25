/**
 * Bounds on what an inbound webhook will hold for a caller it does not
 * know yet. The body is cut off while it is read, before any parsing and
 * before the signature (which needs the bytes); the route answers 413 and
 * logs nothing of it. Each cap sits above what the real gateway can send,
 * so a 413 is never a real event: gateways treat it like any other
 * non-200 and send again.
 *
 * Next buffers at most 10 MB of a body for the middleware, so no cap may
 * reach that: past it a body arrives cut short, not refused.
 */
import { BodyTooLargeError, readCapped } from '@/lib/media/capped-body';

/** Meta documents callbacks of up to 3 MB. */
export const META_MAX_BODY_BYTES = 3 * 1024 * 1024;
/**
 * OpenWA caps its own body at WEBHOOK_MAX_PAYLOAD_BYTES (1 MiB, inline
 * base64 media included, shed above that); four times that leaves room
 * for an operator who raised it.
 */
export const OPENWA_MAX_BODY_BYTES = 4 * 1024 * 1024;
/**
 * Whapi sends media as links, but batches events, each with a base64
 * thumbnail. Read only after the URL's secret was recognised.
 */
export const WHAPI_MAX_BODY_BYTES = 8 * 1024 * 1024;
/** A Yeastar frame is a few KB; the array form batches a few. */
export const YEASTAR_MAX_BODY_BYTES = 256 * 1024;

/**
 * Events in one VERIFIED callback of a WhatsApp gateway. Meta batches up
 * to 1,000, Whapi a handful, OpenWA one. Each costs database calls, so a
 * secret holder's body of 100,000 must not be run. Over it the route
 * answers 413, before any claim: the same body would never get smaller,
 * so 503 would only promise a retry that cannot succeed, while both are
 * redelivered and both are visible in the gateway's delivery log.
 */
export const MAX_EVENTS_PER_CALLBACK = 2000;
/** Frames in one verified Yeastar body (413 for the same reason). */
export const MAX_YEASTAR_EVENTS = 200;

/** The body as text, or null when it is over the cap (answer 413). */
export async function readWebhookBody(
  request: Request,
  maxBytes: number
): Promise<string | null> {
  try {
    return new TextDecoder().decode(await readCapped(request, maxBytes));
  } catch (err) {
    if (err instanceof BodyTooLargeError) return null;
    throw err;
  }
}
