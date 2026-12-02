/**
 * The desk's live list: the last few intake events, as one plain line each.
 * Pure: the component fetches and prints.
 */

export type EventKey = 'filed' | 'waiting' | 'rejected' | 'duplicate';

export interface EventView {
  key: EventKey;
  who: string | null;
  caseNumber: string | null;
  at: string;
}

export function parseEvents(json: unknown): EventView[] {
  const list = (json as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) return [];
  return list.flatMap((e) => {
    if (e === null || typeof e !== 'object') return [];
    const o = e as Record<string, unknown>;
    const at = typeof o.at === 'string' ? o.at : null;
    if (!at) return [];
    const key: EventKey =
      o.state === 'filed'
        ? 'filed'
        : o.state === 'rejected'
          ? 'rejected'
          : o.state === 'duplicate'
            ? 'duplicate'
            : 'waiting';
    return [
      {
        key,
        at,
        who: typeof o.personName === 'string' ? o.personName : null,
        caseNumber: typeof o.caseNumber === 'string' ? o.caseNumber : null,
      },
    ];
  });
}
