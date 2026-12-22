// ============================================================
// The sales activity log (migration 463): the kinds and limits, shared
// by the app's activity panel and the public API so both refuse what
// the database's CHECKs would.
//
// An activity is something that already happened (a call, a meeting, a
// WhatsApp exchange, an email) on a deal or a customer. It is never
// edited; its author or an admin deletes it.
// ============================================================

/** 463's sales_activities_kind_check, in the order the form lists them. */
export const ACTIVITY_KINDS = [
  'call',
  'meeting',
  'whatsapp',
  'email',
  'other',
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const ACTIVITY_TITLE_MAX = 200;
export const ACTIVITY_SUMMARY_MAX = 2000;

/** An activity may be logged at most this far ahead of now: a clock a
 *  little fast, or a time zone read the wrong way, but not a plan. */
export const ACTIVITY_FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

export function isActivityKind(v: unknown): v is ActivityKind {
  return (ACTIVITY_KINDS as readonly unknown[]).includes(v);
}

export type ActivityDraft = {
  kind: ActivityKind;
  title: string;
  summary: string | null;
  occurred_at: string;
};

export type ActivityCheck =
  | { ok: true; draft: ActivityDraft }
  | { ok: false; problem: 'kind' | 'title' | 'summary' | 'occurred_at' };

/**
 * The activity as the database will take it: a trimmed title of 1-200
 * characters, a summary trimmed to null when blank and at most 2000,
 * a known kind, and a time that is not in the future (bar a day's
 * slack). `occurredAt` is an ISO instant; the caller has parsed it.
 */
export function checkActivity(
  input: {
    kind: unknown;
    title: string | null | undefined;
    summary?: string | null;
    occurredAt: string;
  },
  now: number = Date.now()
): ActivityCheck {
  if (!isActivityKind(input.kind)) return { ok: false, problem: 'kind' };
  const title = (input.title ?? '').trim();
  if (!title || title.length > ACTIVITY_TITLE_MAX)
    return { ok: false, problem: 'title' };
  const summary = (input.summary ?? '').trim() || null;
  if (summary && summary.length > ACTIVITY_SUMMARY_MAX)
    return { ok: false, problem: 'summary' };
  const at = Date.parse(input.occurredAt);
  if (!Number.isFinite(at) || at > now + ACTIVITY_FUTURE_SLACK_MS)
    return { ok: false, problem: 'occurred_at' };
  return {
    ok: true,
    draft: { kind: input.kind, title, summary, occurred_at: input.occurredAt },
  };
}

/** A date as a `datetime-local` input's value, in the device's own time. */
export function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

/** A `datetime-local` value (the device's own time) as an ISO instant,
 *  or null when it is blank or not a time. */
export function fromLocalInput(v: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Who may delete an activity: its author, or an admin and up (463's
 *  sales_activities_delete). The database decides; this hides the button. */
export function canDeleteActivity(
  createdBy: string | null,
  me: string | null,
  isAdmin: boolean
): boolean {
  return isAdmin || (!!me && createdBy === me);
}
