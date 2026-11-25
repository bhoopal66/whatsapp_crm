/**
 * The `mailto:` link of a stored e-mail address, or null when it is not
 * one plain address. A `?` or `&` in it would add a Bcc, a subject or a
 * body to the mail a colleague is about to write.
 */
export function mailtoHref(email: string | null | undefined): string | null {
  const address = email?.trim() ?? '';
  if (address.length > 320) return null;
  if (!/^[^\s@?&#,;:<>()[\]"\\]+@[^\s@?&#,;:<>()[\]"\\]+$/.test(address))
    return null;
  const at = address.lastIndexOf('@');
  return `mailto:${encodeURIComponent(address.slice(0, at))}@${encodeURIComponent(address.slice(at + 1))}`;
}
