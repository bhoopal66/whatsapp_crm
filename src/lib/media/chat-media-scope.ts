/**
 * Which chat-media objects are a customer's, and so open only for the
 * people who can see where they were sent (migration 382,
 * `customer_media_visible`). Pure.
 *
 *   inbound/   what a customer or a group member sent (039 mirror)
 *   staged/    what staff attached in the inbox composer (155)
 *   groups/    what staff attached in a group composer (210)
 *   avatars/   a contact's WhatsApp picture
 *
 * Everything else under account-<id>/ is staff content (template and
 * broadcast headers at the top, the voice library) and stays open to the
 * workspace's staff, as is all of flow-media. A folder the server starts
 * writing customer files to must be added here and to 382's comment.
 */
import type { OwnObjectRef } from './own-object';

export const CUSTOMER_MEDIA_FOLDERS = [
  'inbound',
  'staged',
  'groups',
  'avatars',
] as const;

/** Whether this object needs the per-chat check, not just workspace staff. */
export function isCustomerMedia(ref: Pick<OwnObjectRef, 'bucket' | 'path'>) {
  if (ref.bucket !== 'chat-media') return false;
  const segments = ref.path.split('/');
  // account-<id>/<folder>/<name>: a file at the top has no folder.
  return (
    segments.length > 2 &&
    (CUSTOMER_MEDIA_FOLDERS as readonly string[]).includes(segments[1])
  );
}

export type ChatMediaAccess = 'chat' | 'workspace';

/**
 * CHAT_MEDIA_ACCESS: anything but `workspace` checks per chat. `workspace`
 * is the way back to the earlier rule (any staff member of the workspace)
 * without a rebuild, should a screen turn out to need a file the check
 * refuses.
 */
export function chatMediaAccessFromEnv(
  raw: string | undefined
): ChatMediaAccess {
  return raw?.trim().toLowerCase() === 'workspace' ? 'workspace' : 'chat';
}
