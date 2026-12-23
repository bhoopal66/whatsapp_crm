import {
  groupPaceOf,
  slowestPace,
  type GroupPace,
} from '@/lib/submission-groups/pacing';

import {
  isCompanyPhone,
  isNumberDown,
  phoneToStartFrom,
  pickChannelForUser,
  standInFor,
  type StandInNumber,
} from './stand-in';

/**
 * New work shared evenly between the company's phone numbers (466).
 *
 * Without a rule of its own, every new chat, campaign and automatic message
 * went out from the default number, and WhatsApp blocks the phone that starts
 * the most chats. The product owner's rule (2026-12-22): whichever numbers
 * are connected share the new work evenly. An ongoing chat stays on its
 * number, as ever.
 *
 * Pure and browser-safe, like stand-in.ts: channels.ts picks a send's number
 * with it, the screens say with it which number that will be.
 */

/** What one number did today. The figures of `wa_number_load` (466, 476). */
export interface NumberLoad {
  /** New chats started today. */
  today: number;
  /** How many it may start a day. */
  limit: number;
  /** Where a campaign stops, so that staff can still start chats; null: nowhere. */
  campaignLimit: number | null;
  /**
   * New chats started since every number that is connected now has been
   * connected: one that was down all morning is not to catch up.
   */
  recent: number;
  /** When it last started one today; null: it has not. */
  lastAt: number | null;
  /** WhatsApp groups of submissions given to it, counted like `recent`. */
  groups: number;
  /** When it last made one (476); null: it never has. */
  lastGroupAt: number | null;
  /** Since when its phone is linked; null: not known. */
  linkedAt: number | null;
}

/**
 * The numbers that take part, by id. A number that is not in it has a job of
 * its own (an HR line, the official number) and is never given shared work.
 */
export type NumberLoads = ReadonlyMap<string, NumberLoad>;

const time = (v: unknown): number | null => {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

/** The answer of `wa_number_load`. Null: new work is not shared. */
export function parseNumberLoads(answer: unknown): NumberLoads | null {
  const { on, numbers } = (answer ?? {}) as { on?: unknown; numbers?: unknown };
  if (on !== true || !Array.isArray(numbers)) return null;
  return new Map(
    (numbers as Record<string, unknown>[]).map((n) => [
      String(n.id),
      {
        today: Number(n.today),
        limit: Number(n.limit),
        campaignLimit:
          typeof n.campaign_limit === 'number' ? n.campaign_limit : null,
        recent: Number(n.recent),
        lastAt: time(n.last_at),
        groups: Number(n.groups),
        lastGroupAt: time(n.last_group_at),
        linkedAt: time(n.linked_at),
      },
    ])
  );
}

/** It may still start a chat today. */
const hasRoom = (load: NumberLoad) => load.today < load.limit;

/** Negative: `a` is asked first. */
function compareLoad(a: NumberLoad, b: NumberLoad): number {
  return (
    Number(hasRoom(b)) - Number(hasRoom(a)) ||
    a.recent - b.recent ||
    (a.lastAt ?? 0) - (b.lastAt ?? 0)
  );
}

/**
 * The connected number whose turn it is: one that may still start a chat
 * today, then the one with the fewest, then the one whose last is longest
 * ago, then the order given (oldest number first). With every number at its
 * limit still a number: the send's own check says why it stops. Null: none of
 * them takes part, or none is connected.
 */
export function leastBusy<T extends StandInNumber>(
  numbers: readonly T[],
  loads: NumberLoads
): T | null {
  let best: { number: T; load: NumberLoad } | null = null;
  for (const number of numbers) {
    const load = loads.get(number.id);
    if (!load || isNumberDown(number)) continue;
    if (!best || compareLoad(load, best.load) < 0) best = { number, load };
  }
  return best?.number ?? null;
}

/** Which numbers can make the next WhatsApp group of a submission. */
export interface GroupTurn<T> {
  /** The one whose turn it is first. */
  ready: T[];
  /** Those that still rest after their phone was linked (457), the first to be done first. */
  resting: T[];
  /** What each of `ready` keeps. */
  pace: GroupPace;
  /** When the first of `resting` is done; null: none rests. */
  restsUntil: Date | null;
}

/**
 * The company's phones make the WhatsApp groups one after another, so that the
 * load is divided between them (the product owner's rule, 2026-12-23): the
 * next is the one whose last group is longest ago, then the one that was given
 * the fewest, then the order given. One that is disconnected, or takes no part
 * in shared work, is left out.
 */
export function groupTurn<T extends StandInNumber>(
  numbers: readonly T[],
  loads: NumberLoads,
  now: Date
): GroupTurn<T> {
  const ready: { number: T; load: NumberLoad; pace: GroupPace }[] = [];
  const resting: { number: T; until: Date }[] = [];
  for (const number of numbers) {
    const load = loads.get(number.id);
    if (!load || isNumberDown(number)) continue;
    const linkedAt = load.linkedAt === null ? null : new Date(load.linkedAt);
    const pace = groupPaceOf(linkedAt, now);
    if ('restsUntil' in pace) resting.push({ number, until: pace.restsUntil });
    else ready.push({ number, load, pace });
  }
  ready.sort(
    (a, b) =>
      (a.load.lastGroupAt ?? 0) - (b.load.lastGroupAt ?? 0) ||
      a.load.groups - b.load.groups
  );
  resting.sort((a, b) => a.until.getTime() - b.until.getTime());
  return {
    ready: ready.map((r) => r.number),
    resting: resting.map((r) => r.number),
    pace: slowestPace(ready.map((r) => r.pace)),
    restsUntil: resting[0]?.until ?? null,
  };
}

/** The number whose turn it is, one that still rests after the others. Null: none, or new work is not shared. */
export function nextGroupHost<T extends StandInNumber>(
  numbers: readonly T[],
  loads: NumberLoads | null | undefined,
  now: Date
): T | null {
  if (!loads) return null;
  const { ready, resting } = groupTurn(numbers, loads, now);
  return ready[0] ?? resting[0] ?? null;
}

/**
 * Whether the work without a rule of its own is shared: the default number
 * takes part, and not alone.
 */
export function isShared(
  defaultId: string | undefined,
  loads: NumberLoads | null
): loads is NumberLoads {
  return (
    !!loads && loads.size > 1 && defaultId !== undefined && loads.has(defaultId)
  );
}

/**
 * The number a new chat starts from when the rules without sharing name
 * `wanted`. Work that was never the shared numbers' stays where it is: on the
 * official number, or on somebody's HR line. Not where `wanted` was only next
 * in line (`chosen` false): an HR line nobody named is not for a customer.
 * `usable`: the numbers the sender may start from. `shownId`: the one their
 * screen named, which holds while it can still do it.
 */
export function sharedStart<T extends StandInNumber>(
  wanted: T,
  usable: readonly T[],
  loads: NumberLoads | null,
  shownId?: string | null,
  chosen = true
): T {
  if (!loads || (chosen && !loads.has(wanted.id))) return wanted;
  const shown = usable.find((n) => n.id === shownId && !isNumberDown(n));
  const shownLoad = shown && loads.get(shown.id);
  if (shown && shownLoad && hasRoom(shownLoad)) return shown;
  return leastBusy(usable, loads) ?? wanted;
}

/** An admin limited who may use it (314). Nobody left on it: still limited. */
const isLimited = (n: StandInNumber) =>
  !!(n.accessRestricted ?? n.access_restricted);

/**
 * Of `numbers`, those that do the work nobody does by hand: a campaign, an
 * automation, the API. One that an admin limited to certain people (314) is
 * for them, unless the default number, which did all of that work before it
 * was shared, is limited itself.
 */
export function openToAll<T extends StandInNumber>(
  numbers: readonly T[]
): readonly T[] {
  return numbers.some((n) => (n.isPrimary ?? n.is_primary) && isLimited(n))
    ? numbers
    : numbers.filter((n) => !isLimited(n));
}

/** Which numbers a person may start a chat from (migrations 060 and 314). */
export interface NumberAccess {
  /** Those they are allocated to. */
  mine: readonly string[];
  /** Those nobody is allocated to, and no admin limited. */
  open: ReadonlySet<string>;
  /** An owner or admin: any number. */
  every: boolean;
}

/** `rows`: every allocation of the workspace. */
export function accessTo<T extends StandInNumber>(
  numbers: readonly T[],
  rows: ReadonlyArray<{ config_id: string; user_id: string }>,
  userId: string | null,
  every: boolean
): NumberAccess {
  const taken = new Set(rows.map((r) => r.config_id));
  return {
    mine: rows.filter((r) => r.user_id === userId).map((r) => r.config_id),
    open: new Set(
      numbers.filter((n) => !taken.has(n.id) && !isLimited(n)).map((n) => n.id)
    ),
    every,
  };
}

/** Null: any number. */
const usableIds = (access: NumberAccess | null): ReadonlySet<string> | null =>
  !access || access.every ? null : new Set([...access.mine, ...access.open]);

/** Those a new chat may be given to. */
function startable<T extends StandInNumber>(
  numbers: readonly T[],
  access: NumberAccess | null
): readonly T[] {
  if (!access) return openToAll(numbers);
  const ids = usableIds(access);
  return ids ? numbers.filter((n) => ids.has(n.id)) : numbers;
}

/**
 * The number a new chat starts from: `routed` (the one this work has in the
 * sending rules, else the default), adjusted for who is sending; while the
 * phones share new chats (`loads`), the one whose turn it is of those the
 * sender may use, their own and the open ones alike, or somebody who was given
 * the default number would start every chat from it; and while that one is
 * disconnected, a connected one they may use. `access` null: nobody sends it
 * by hand. The server's choice and the screens' prediction.
 */
export function newChatNumber<T extends StandInNumber>(
  numbers: readonly T[],
  routed: T,
  access: NumberAccess | null,
  loads: NumberLoads | null,
  shownId?: string | null
): T {
  const wanted =
    !access || (access.every && access.mine.length === 0)
      ? routed
      : pickChannelForUser(numbers, access.mine, routed, access.open);
  const start = sharedStart(
    wanted,
    startable(numbers, access),
    loads,
    shownId,
    wanted.id === routed.id || !!access?.mine.includes(wanted.id)
  );
  if (!isNumberDown(start)) return start;
  return (
    standInFor(start, numbers, {
      allowedIds: usableIds(access),
      preferIds: access?.mine,
    }) ?? start
  );
}

/**
 * The same for a message that belongs on a phone, which the official number
 * would refuse in a new chat. `rule`: the number this work has in the sending
 * rules; a phone comes first. `lastId`: for a chat on the official number, the
 * phone it went over before (`readLastPhone`), which it stays on. Null: no
 * phone here.
 */
export function newChatPhone<T extends StandInNumber>(
  numbers: readonly T[],
  provider: string,
  access: NumberAccess | null,
  {
    rule,
    loads,
    lastId,
    shownId,
  }: {
    rule: T | null;
    loads: NumberLoads | null;
    lastId?: string | null;
    shownId?: string | null;
  }
): T | null {
  const phones = numbers.filter(isCompanyPhone);
  if (rule && isCompanyPhone(rule)) {
    return newChatNumber(phones, rule, access, null);
  }
  const first = phoneToStartFrom(
    phones,
    provider,
    access?.mine ?? [],
    usableIds(access)
  );
  if (!first || !loads) return first;
  const usable = startable(phones, access);
  return (
    (access ? usable : phones).find(
      (n) => n.id === lastId && !isNumberDown(n)
    ) ??
    sharedStart(
      first,
      usable,
      loads,
      shownId,
      !!access?.mine.includes(first.id)
    )
  );
}
