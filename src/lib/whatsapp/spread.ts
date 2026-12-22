import { groupPaceOf } from '@/lib/submission-groups/pacing';

import { isNumberDown, type StandInNumber } from './stand-in';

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

/** What one number did today. The figures of `wa_number_load` (466). */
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

/**
 * The connected number of `numbers` (ones that can make WhatsApp groups) that
 * takes the next group: the one that was given the fewest, and one that still
 * rests after its phone was linked (457) after the others. Null as above.
 */
export function nextGroupHost<T extends StandInNumber>(
  numbers: readonly T[],
  loads: NumberLoads | null | undefined,
  now: Date
): T | null {
  const [next] = numbers
    .flatMap((number) => {
      const load = loads?.get(number.id);
      if (!load || isNumberDown(number)) return [];
      const linkedAt = load.linkedAt === null ? null : new Date(load.linkedAt);
      const rests = Number('restsUntil' in groupPaceOf(linkedAt, now));
      return [{ number, rests, groups: load.groups }];
    })
    .sort((a, b) => a.rests - b.rests || a.groups - b.groups);
  return next?.number ?? null;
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
 * official number, or on somebody's HR line. `usable`: the numbers the sender
 * may start from. `shownId`: the one their screen named, which holds while it
 * can still do it.
 */
export function sharedStart<T extends StandInNumber>(
  wanted: T,
  usable: readonly T[],
  loads: NumberLoads | null,
  shownId?: string | null
): T {
  if (!loads?.has(wanted.id)) return wanted;
  const shown = usable.find((n) => n.id === shownId && !isNumberDown(n));
  const shownLoad = shown && loads.get(shown.id);
  if (shown && shownLoad && hasRoom(shownLoad)) return shown;
  return leastBusy(usable, loads) ?? wanted;
}
