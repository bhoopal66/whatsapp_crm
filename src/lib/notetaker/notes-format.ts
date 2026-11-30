/**
 * Meeting notes as data: the shape, the parser for the model's JSON
 * answer and the stored form (notetaker_sessions.notes). Pure and
 * client-safe: the screen reads notes through it; only notes.ts calls
 * the AI.
 */
export interface ActionItem {
  task: string;
  owner: string | null;
  due: string | null;
}

export interface MeetingNotes {
  summary: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: ActionItem[];
}

export const NOTES_MAX_OUTPUT_TOKENS = 1_500;
const MAX_ITEMS = 20;

const text = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

const list = (v: unknown): string[] =>
  Array.isArray(v)
    ? v
        .map((x) => text(x, 500))
        .filter((x): x is string => x !== null)
        .slice(0, MAX_ITEMS)
    : [];

/** The model's answer as notes; null when it holds nothing usable. */
export function parseNotes(raw: string): MeetingNotes | null {
  const trimmed = raw.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data: unknown;
  try {
    data = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const o = data as Record<string, unknown>;
  const actionItems: ActionItem[] = Array.isArray(o.action_items)
    ? o.action_items
        .map((a): ActionItem | null => {
          if (!a || typeof a !== 'object') return null;
          const r = a as Record<string, unknown>;
          const task = text(r.task, 500);
          return task
            ? { task, owner: text(r.owner, 100), due: text(r.due, 50) }
            : null;
        })
        .filter((a): a is ActionItem => a !== null)
        .slice(0, MAX_ITEMS)
    : [];
  const notes: MeetingNotes = {
    summary: text(o.summary, 2000) ?? '',
    keyPoints: list(o.key_points),
    decisions: list(o.decisions),
    actionItems,
  };
  const empty =
    !notes.summary &&
    notes.keyPoints.length === 0 &&
    notes.decisions.length === 0 &&
    notes.actionItems.length === 0;
  return empty ? null : notes;
}

/** As stored in notetaker_sessions.notes (snake_case JSON). */
export function notesToJson(n: MeetingNotes) {
  return {
    summary: n.summary,
    key_points: n.keyPoints,
    decisions: n.decisions,
    action_items: n.actionItems,
  };
}

/** Back from notetaker_sessions.notes; null when it is not notes. */
export function notesFromJson(v: unknown): MeetingNotes | null {
  if (!v || typeof v !== 'object') return null;
  return parseNotes(JSON.stringify(v));
}
