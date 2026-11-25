// The media-keeping switch of one WhatsApp number (Settings → numbers).
//
// Saved through the server: no session may write whatsapp_config (322).

/** The update matched no row: the number or the right to change it went. */
export class MirrorNotSavedError extends Error {}

/** Throws when the switch was not saved; the caller puts it back. */
export async function saveMirrorInboundMedia(
  configId: string,
  next: boolean
): Promise<void> {
  const res = await fetch(`/api/whatsapp/channels/${encodeURIComponent(configId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mirror_inbound_media: next }),
  });
  if (res.status === 403 || res.status === 404) throw new MirrorNotSavedError();
  if (!res.ok) throw new Error(`PATCH whatsapp channel: ${res.status}`);
}
