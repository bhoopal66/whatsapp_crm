import type { AttendeeResponse } from '@/lib/calendar/feed';
import type { SeriesRow } from '@/lib/calendar/ui/drag';
import { RequestError } from '@/lib/http/failure';

/** GET /api/calendar/events/[id]. */
export interface EventDetail {
  event: SeriesRow & {
    id: string;
    title: string;
    description: string | null;
    location: string | null;
    color: string;
    rrule: string | null;
    exdates: string[] | null;
    visibility: string;
    reminders: number[] | null;
    status: string;
    created_by: string;
    updated_at: string;
  };
  attendees: {
    user_id: string;
    response: AttendeeResponse;
    responded_at: string | null;
  }[];
  canEdit: boolean;
  /** The organiser, or an admin for a leaver's event (278). */
  canDelete: boolean;
}

/** JSON in and out; a non-2xx throws a `RequestError`. */
export async function calendarFetch<T>(
  url: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    signal: init.signal,
    headers:
      init.body === undefined
        ? undefined
        : { 'Content-Type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new RequestError(res.status, data);
  return data as T;
}

/** The HTTP status a `calendarFetch` error carries, else null. */
export const errorStatus = (err: unknown): number | null =>
  err instanceof RequestError ? err.status : null;
