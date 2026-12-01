import { pickActiveProfile } from '@/lib/auth/active-profile';
import { createClient } from '@/lib/supabase/client';
import { chatMediaStoredMime, safeStoredMime } from './safe-mime';

/**
 * Shared media-upload helper for Supabase Storage buckets that use the
 * account-scoped path convention introduced in migration 020
 * (`flow-media`) and reused by migration 023 (`chat-media`):
 *
 *   <bucket>/account-<account_id>/<timestamp>-<basename>.<ext>
 *
 * The first path segment (`account-<uuid>`) is what the bucket's RLS
 * write policies match on, so every caller MUST go through here rather
 * than hand-rolling a path — a mismatched segment is silently rejected
 * by RLS. Both the Flows builder (`node-config-form`) and the inbox
 * composer call this so the logic lives in exactly one place.
 */

/**
 * 16 MB — the `flow-media` bucket's `file_size_limit` (016/020), and the
 * ceiling for a Flows builder upload. `chat-media` keeps more since 379:
 * see {@link CHAT_MEDIA_MAX_BYTES}.
 */
export const MEDIA_MAX_BYTES = 16 * 1024 * 1024;

/**
 * 100 MB — the `chat-media` bucket's `file_size_limit` since migration 379
 * (16 MB before), and so the largest received WhatsApp file the inbound
 * mirror keeps: a 27.8 MB document sent into a group was never copied and
 * died with the gateway's link. Self-hosted Storage needs its own
 * `FILE_SIZE_LIMIT` at least this high. Sends keep WhatsApp's per-kind caps
 * ({@link MEDIA_MAX_BYTES_BY_KIND}).
 */
export const CHAT_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Per-kind upload ceilings that mirror Meta's WhatsApp Cloud API caps so
 * a file that the bucket would accept (≤16 MB) but Meta would reject is
 * caught client-side BEFORE upload — otherwise it lands in storage as an
 * orphan and the send fails with a confusing 400. Images are Meta's
 * tightest cap at 5 MB; documents are held at the 16 MB bucket limit
 * (Meta allows 100 MB, but the bucket — and shared-hosting upload UX —
 * caps lower).
 */
export const MEDIA_MAX_BYTES_BY_KIND = {
  image: 5 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  document: 16 * 1024 * 1024,
} as const;

/**
 * Build the account-scoped object path for an upload. Pure + exported so
 * it can be unit-tested without a Supabase client.
 *
 * - `basename` is stripped of its extension, lower-cased non-safe chars
 *   are collapsed to `_`, and it's capped at 40 chars (falls back to
 *   "file" when empty).
 * - The timestamp + the original name keep collisions between two
 *   concurrent uploads astronomically unlikely.
 *
 * `now = null` omits the timestamp prefix entirely. That's for callers
 * whose name is already unique AND who need the path to be *stable*
 * across repeated calls — the inbound mirror (`@/lib/whatsapp/
 * mirror-inbound-media`) keys on Meta's media id so a redelivered
 * webhook rewrites one object instead of orphaning a second copy.
 *
 * `subfolder` inserts one level below `account-<id>`. In `chat-media` a
 * browser upload goes to the top of that folder, `staged/` or `groups/`
 * only: migration 283 lists them, and every other folder is written by
 * the server (service role).
 */
export function buildMediaPath(
  accountId: string,
  fileName: string,
  now: number | null = Date.now(),
  subfolder?: string
): string {
  // Only treat the trailing segment as an extension when there's a real
  // one — a bare name like "README" has no extension and falls back to
  // "bin" rather than becoming "readme".
  const hasExt = /\.[^.]+$/.test(fileName);
  // The extension reaches the object path too: "a.100%" or "x.tar gz" would
  // make a path parseOwnObjectPath refuses.
  const rawExt = hasExt ? fileName.split('.').pop()!.toLowerCase() : '';
  const ext = /^[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : 'bin';
  const safeBase =
    fileName
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 40) || 'file';
  const dir = subfolder
    ? `account-${accountId}/${subfolder}`
    : `account-${accountId}`;
  const stamp = now === null ? '' : `${now}-`;
  return `${dir}/${stamp}${safeBase}.${ext}`;
}

export interface UploadAccountMediaResult {
  /** Public URL Meta can fetch at send time. */
  publicUrl: string;
  /** Storage object path (account-scoped). */
  path: string;
}

/**
 * Upload a file to an account-scoped Storage bucket and return its public
 * URL. Throws with a user-facing message on auth / account-resolution /
 * upload failure — callers surface it via a toast.
 *
 * Size validation is the caller's responsibility (limits can differ per
 * feature); `MEDIA_MAX_BYTES` is exported for the common case.
 */
export async function uploadAccountMedia(
  bucket: string,
  file: File,
  options?: { subfolder?: string }
): Promise<UploadAccountMediaResult> {
  const supabase = createClient();

  const {
    data: { user },
    error: userErr,
  } = await supabase.auth.getUser();
  if (userErr || !user) {
    throw new Error('Not signed in.');
  }

  // Resolve account_id so the path is account-scoped (matches the
  // bucket's RLS write policy from migration 020/023). User-scoped
  // paths would be rejected.
  // `*` and the active row: one profile per workspace since 083, and a
  // database without 083 has no `is_active` to name.
  const { data: profileRows, error: profileErr } = await supabase
    .from('profiles')
    .select('*')
    .eq('user_id', user.id);
  const profile = pickActiveProfile(profileRows);
  if (profileErr || !profile?.account_id) {
    throw new Error('Could not resolve your account.');
  }

  const path = buildMediaPath(
    profile.account_id as string,
    file.name,
    Date.now(),
    options?.subfolder
  );
  const { error: upErr } = await supabase.storage
    .from(bucket)
    .upload(path, file, {
      cacheControl: '3600',
      upsert: false,
      // Never the browser's word for it: html/svg/xml would be served as
      // script from the app's origin.
      contentType:
        bucket === 'chat-media'
          ? chatMediaStoredMime(file.type)
          : safeStoredMime(file.type),
    });
  if (upErr) throw new Error(upErr.message);

  const {
    data: { publicUrl },
  } = supabase.storage.from(bucket).getPublicUrl(path);

  return { publicUrl, path };
}

/**
 * Delete a previously-uploaded object. Used to GC media that was staged
 * (uploaded) but never sent — a cancelled draft or a failed Meta send —
 * so abandoned attachments don't accumulate in the public bucket. The
 * DELETE is gated by RLS: a caller can only remove objects they uploaded
 * themselves, in their own account folder (migration 283).
 *
 * Best-effort: callers fire-and-forget and swallow errors (a missed
 * delete is a storage nit, not something to surface to the user).
 */
export async function deleteAccountMedia(
  bucket: string,
  path: string
): Promise<void> {
  const supabase = createClient();
  const { error } = await supabase.storage.from(bucket).remove([path]);
  if (error) throw new Error(error.message);
}
