import type { SupabaseClient } from '@supabase/supabase-js';

import { ownMediaUrlProblem, parseOwnObjectUrl } from '@/lib/media/own-object';
import type {
  WhatsAppChannel,
  WhatsAppProvider,
} from '@/lib/whatsapp/channels';
import { isMetaMediaHost } from '@/lib/whatsapp/meta-api';
import {
  mirrorInboundMedia,
  type MirrorStorage,
} from '@/lib/whatsapp/mirror-inbound-media';
import { downloadMedia, getMediaUrl } from '@/lib/whatsapp/provider';
import { isWhapiMediaHost } from '@/lib/whatsapp/whapi-api';

import { recordCustomerDocument, type CustomerDocumentInput } from './record';

/**
 * How long one filing copy may take before it gives up. The copy runs
 * inside the webhook route's `after()` (maxDuration 60) next to the rest
 * of the fan-out, so it gets a third of that and no more.
 */
export const FILING_COPY_TIMEOUT_MS = 20_000;

/**
 * A URL naming an object of this account in our own `chat-media` bucket:
 * the worker reads it from Storage. Matched on the path, whatever the
 * origin, because the public origin changes with the tunnel.
 */
export function isOwnStorageUrl(url: string, accountId: string): boolean {
  const ref = parseOwnObjectUrl(url);
  return ref?.bucket === 'chat-media' && ref.accountId === accountId;
}

/**
 * A link the NAS worker, which holds no gateway credentials, can still
 * download: https, and not a gateway media host. No Meta link
 * qualifies, whatever its host: Cloud API media is always fetched with
 * the access token (a lookaside URL also expires in minutes). A Whapi
 * `/media/` link needs the channel token; an OpenWA link is a loopback
 * endpoint behind an API key, whatever its shape. What is left is a
 * public link such as the storage URL Whapi's auto-download hands out.
 */
export function isCredentialFreeLink(
  url: string,
  provider: WhatsAppProvider
): boolean {
  if (provider === 'openwa' || provider === 'meta') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  return !isMetaMediaHost(parsed) && !isWhapiMediaHost(parsed);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** The record input, less the URL: the copy decides which URL to file. */
export type FilingRecordInput = DistributiveOmit<
  CustomerDocumentInput,
  'mediaUrl'
>;

/** The inbound attachment, as the gateway described it. */
export interface FilingMedia {
  /** The gateway's download link, if the payload (or a lookup) had one. */
  link: string | null;
  /** The gateway's media id, resolved through `getMediaUrl` when `link` is null. */
  id: string | null;
  /** The mirror's deterministic object id (the media id, else the message id). */
  objectId: string;
  mimeType: string | null;
  fileSize: number | null;
  fileName: string | null;
  /** Message timestamp, epoch seconds. */
  messageTimestamp: string | number | null;
}

export interface FilingCopyDeps {
  mirror: typeof mirrorInboundMedia;
  getMediaUrl: typeof getMediaUrl;
  download: typeof downloadMedia;
  timeoutMs: number;
}

// Bound lazily: reading an imported binding at module load breaks every
// test that mocks `@/lib/whatsapp/provider` without these exports
// (vitest throws on the missing export as soon as this module loads).
const DEFAULT_DEPS: FilingCopyDeps = {
  mirror: (args) => mirrorInboundMedia(args),
  getMediaUrl: (args) => getMediaUrl(args),
  download: (args) => downloadMedia(args),
  timeoutMs: FILING_COPY_TIMEOUT_MS,
};

function recordLabel(record: FilingRecordInput): string {
  return record.source === 'submission_group'
    ? `group message ${record.groupMessageId}`
    : `message ${record.messageRowId}`;
}

/** What a durable copy recorded (178): the folder's reference, not a row id. */
export interface FiledDocument {
  ref: string;
  mediaUrl: string;
}

interface FilingCopy {
  admin: Pick<SupabaseClient, 'rpc'> & { storage: MirrorStorage };
  channel: () => WhatsAppChannel;
  media: FilingMedia;
  record: FilingRecordInput;
  deps?: Partial<FilingCopyDeps>;
}

/**
 * File a customer document whose stored URL the NAS worker could not
 * fetch: copy the bytes into our own bucket first, exactly as the
 * inbound mirror does (same storage, account folder, deterministic
 * object id and gateway credentials), then record the copy's URL.
 *
 * Without a copy it records the gateway link only when that link needs
 * no credentials; otherwise it records nothing and logs one line naming
 * the message (ids only), because a record of a URL the worker can never
 * download is a document that only looks filed.
 *
 * The channel is a thunk so a caller that has not loaded one yet (the
 * group path) pays for it only here, and never for a file that is in our
 * bucket. Never throws, and a copy that lost the race with the timeout but
 * is still running can never reject unhandled: the caller awaits this
 * inside the route's `after()`.
 */
export async function fileWithDurableCopy(
  args: FilingCopy
): Promise<FiledDocument | null> {
  const { admin, media, record } = args;
  const label = recordLabel(record);

  try {
    // Already our own object (a submission-group file is copied before
    // it is recorded): filed as is, as the inbox files a mirrored one.
    // Downloading it again would only fetch our private bucket's public
    // path, which refuses, and log a failed mirror for every document.
    const mediaUrl =
      media.link && isOwnStorageUrl(media.link, record.accountId)
        ? media.link
        : await durableLink(args);
    if (!mediaUrl) {
      console.error(`[customer-docs] no durable copy for ${label}`);
      return null;
    }
    const ref = await recordCustomerDocument(admin, {
      ...record,
      mediaUrl,
    } as CustomerDocumentInput);
    return ref ? { ref, mediaUrl } : null;
  } catch (err) {
    // The error's name only: a gateway or fetch message can carry a URL.
    console.error(
      `[customer-docs] filing failed for ${label}: ${
        err instanceof Error ? err.name : typeof err
      }`
    );
    return null;
  }
}

/** Our copy of the file, made here, else the gateway's link when the worker can use it, else null. */
async function durableLink(args: FilingCopy): Promise<string | null> {
  const { admin, media } = args;
  const deps: FilingCopyDeps = { ...DEFAULT_DEPS, ...args.deps };
  const channel = args.channel();
  let link = media.link;
  let mimeType = media.mimeType;
  let fileSize = media.fileSize;

  const copy = (async (): Promise<string | null> => {
    if (!link) {
      if (!media.id) return null;
      const info = await deps.getMediaUrl({ channel, mediaId: media.id });
      link = info.url;
      mimeType = mimeType ?? info.mimeType;
      fileSize = fileSize ?? info.fileSize;
    }
    return deps.mirror({
      storage: admin.storage,
      accountId: channel.accountId,
      mediaId: media.objectId,
      downloadUrl: link,
      accessToken: channel.accessToken,
      download: ({ downloadUrl, maxBytes }) =>
        deps.download({ channel, downloadUrl, maxBytes }),
      mimeType: mimeType ?? undefined,
      fileSize,
      fileName: media.fileName,
      messageTimestamp: media.messageTimestamp,
    });
    // Swallowed here, before the race, so a copy still running after
    // the timeout has nobody left to reject to.
  })().catch(() => null);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deps.timeoutMs);
  });
  let mirrored: string | null;
  try {
    mirrored = await Promise.race([copy, timedOut]);
  } finally {
    clearTimeout(timer);
  }
  if (mirrored) return mirrored;
  return link &&
    isCredentialFreeLink(link, channel.provider) &&
    // Another workspace's object, or a signed link to our Storage, is
    // never filed as this one's: our bucket is private, so the copy of
    // such a link always fails and this fallback would record it.
    !ownMediaUrlProblem(link, channel.accountId)
    ? link
    : null;
}
