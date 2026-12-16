import { isLinkedDeviceNumber } from './channel-management';

/**
 * Which connected number does a disconnected one's work.
 *
 * The product owner's rule (2026-12-16): new work (a new chat, an
 * automatic message, a new group) goes out from another suitable number
 * instead of failing, while an ongoing chat is never moved by the CRM:
 * the person is asked, and only their answer moves it (the 061 pin).
 *
 * Pure and browser-safe: `channels.ts` applies it to a send, the screens
 * use it to say which number that will be. So both spellings are read,
 * the server's channel and the browser's row.
 */
export interface StandInNumber {
  id: string;
  provider: string;
  /** `whatsapp_config.status`, kept current by channel-health.ts. */
  status?: string | null;
  isPrimary?: boolean;
  is_primary?: boolean;
  isPersonal?: boolean;
  is_personal?: boolean;
}

/**
 * Known to be down. Only the health check's definite 'disconnected'
 * counts: any other word is tried, and the gateway answers.
 */
export function isNumberDown(n: { status?: string | null }): boolean {
  return n.status === 'disconnected';
}

/**
 * The same kind of number: the Cloud API, or a phone (Whapi, OpenWA).
 * Phones do each other's work, plain text at any time included. Nothing
 * stands in for the Cloud API: what is routed there must not go out from
 * a phone, which WhatsApp would restrict for it.
 */
export function isSameKindOfNumber(a: string, b: string): boolean {
  return a === b || (isLinkedDeviceNumber(a) && isLinkedDeviceNumber(b));
}

/** A company phone number. */
function isCompanyPhone(n: StandInNumber): boolean {
  return !(n.isPersonal ?? n.is_personal) && isLinkedDeviceNumber(n.provider);
}

/**
 * `numbers`, best first: those in `preferIds` (the person's own), then
 * the same gateway as `provider`, then the default, then the order given
 * (oldest first).
 */
export function inStandInOrder<T extends StandInNumber>(
  numbers: readonly T[],
  provider: string,
  preferIds: readonly string[] = []
): T[] {
  const rank = (n: T) =>
    (preferIds.includes(n.id) ? 0 : 4) +
    (n.provider === provider ? 0 : 2) +
    ((n.isPrimary ?? n.is_primary) ? 0 : 1);
  return numbers
    .map((n, i) => ({ n, i }))
    .sort((a, b) => rank(a.n) - rank(b.n) || a.i - b.i)
    .map(({ n }) => n);
}

/**
 * The connected company number that stands in for `wanted`, or null when
 * there is none. `allowedIds`: the numbers this person may use (null or
 * absent: any of them).
 */
export function standInFor<T extends StandInNumber>(
  wanted: T,
  numbers: readonly T[],
  opts: {
    allowedIds?: ReadonlySet<string> | null;
    preferIds?: readonly string[];
  } = {}
): T | null {
  if (!isLinkedDeviceNumber(wanted.provider)) return null;
  const candidates = numbers.filter(
    (n) =>
      n.id !== wanted.id &&
      isCompanyPhone(n) &&
      !isNumberDown(n) &&
      (!opts.allowedIds || opts.allowedIds.has(n.id))
  );
  return (
    inStandInOrder(candidates, wanted.provider, opts.preferIds ?? [])[0] ?? null
  );
}

/**
 * The phone number a chat starts from when the caller asked for one (the
 * Contact screen's plain message, which the Cloud API would refuse): the
 * person's own (`mine`), on whichever gateway it is, then another they
 * may use (`usableIds`, null: any), a connected one before a disconnected
 * one. `provider` only breaks ties. Someone who may use no phone at all
 * gets the default, connected or not: never a colleague's. Null: no phone
 * here.
 */
export function phoneToStartFrom<T extends StandInNumber>(
  numbers: readonly T[],
  provider: string,
  mine: readonly string[],
  usableIds: ReadonlySet<string> | null
): T | null {
  const phones = numbers.filter(isCompanyPhone);
  const usable = phones.filter((n) => !usableIds || usableIds.has(n.id));
  if (usable.length === 0) return inStandInOrder(phones, provider)[0] ?? null;
  const ordered = inStandInOrder(usable, provider, mine);
  return ordered.find((n) => !isNumberDown(n)) ?? ordered[0];
}
