/**
 * One WhatsApp message, two ids: every phone in a group hands the CRM its own
 * copy, and each gateway writes WhatsApp's key for it another way.
 *
 *   OpenWA  true_<group>@g.us_<KEY>_<sender>   KEY in hex
 *   Whapi   <KEY>-<suffix>                     KEY's bytes in base64 without
 *                                              padding, '.' for '+', '_' for '/'
 *
 * The suffix differs from copy to copy, so only the key can be compared:
 * read out of an id (`messageKey`), or looked for in stored ones (`idPatterns`).
 */
const OPENWA_ID = /^(?:true|false)_[^_]+@g\.us_([0-9A-F]{16,64})(?:_|$)/i;
const WHAPI_ID = /^([A-Za-z0-9._]{8,90})-/;

/** The key in upper-case hex, as OpenWA's ids carry it; null when `id` has none we can read. */
export function messageKey(id: string): string | null {
  const hex = OPENWA_ID.exec(id)?.[1];
  if (hex) return hex.toUpperCase();
  const encoded = WHAPI_ID.exec(id)?.[1];
  if (!encoded) return null;
  try {
    return Array.from(
      atob(encoded.replace(/\./g, '+').replace(/_/g, '/')),
      (c) => c.charCodeAt(0).toString(16).padStart(2, '0')
    )
      .join('')
      .toUpperCase();
  } catch {
    return null;
  }
}

/** LIKE patterns of the ids with this key: OpenWA's, and Whapi's ('_' stands for any character there, itself included). */
export function idPatterns(key: string): [string, string] {
  const bytes = (key.match(/../g) ?? []).map((b) => parseInt(b, 16));
  const encoded = btoa(String.fromCharCode(...bytes))
    .replace(/=+$/, '')
    .replace(/\+/g, '.')
    .replace(/\//g, '_');
  return [`%${key}%`, `${encoded}-%`];
}
