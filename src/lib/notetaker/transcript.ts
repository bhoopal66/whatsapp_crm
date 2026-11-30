/**
 * A meeting transcript as the CRM keeps it: Vexa's segments cut down to
 * what is shown and summarised (`start` and `end` in seconds from the
 * start, the speaker's name as the meeting showed it, the text), in time
 * order, each once. Live drafts (`completed: false`) are kept: a meeting
 * that ends abruptly may have no final version of its last words.
 */
export interface TranscriptSegment {
  start: number;
  end: number;
  speaker: string | null;
  text: string;
}

const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : 0;

export function normalizeSegments(raw: unknown): TranscriptSegment[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: TranscriptSegment[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const s = r as Record<string, unknown>;
    // Meet's chat is captured too (`source: 'chat'`); it is not speech.
    if (s.source === 'chat') continue;
    const text = typeof s.text === 'string' ? s.text.trim() : '';
    if (!text) continue;
    const start = num(s.start);
    const key =
      typeof s.segment_id === 'string' || typeof s.segment_id === 'number'
        ? `id:${s.segment_id}`
        : `at:${start}:${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const speaker =
      typeof s.speaker === 'string' && s.speaker.trim()
        ? s.speaker.trim().slice(0, 100)
        : null;
    out.push({
      start,
      end: Math.max(start, num(s.end)),
      speaker,
      text: text.slice(0, 5000),
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** "m:ss" (or "h:mm:ss") for a segment's start. */
export function clock(seconds: number): string {
  const t = Math.max(0, Math.floor(seconds));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** The longest transcript sent to the AI, in characters. */
export const NOTES_INPUT_MAX = 60_000;

/**
 * The transcript as plain lines for the AI ("[m:ss] Name: text"); the
 * middle is cut, never the end, when it is longer than `max`.
 */
export function transcriptText(
  segments: readonly TranscriptSegment[],
  max = NOTES_INPUT_MAX
): string {
  const lines = segments.map(
    (s) => `[${clock(s.start)}] ${s.speaker ?? 'Speaker'}: ${s.text}`
  );
  const all = lines.join('\n');
  if (all.length <= max) return all;
  const half = Math.floor((max - 40) / 2);
  return `${all.slice(0, half)}\n[… part of the meeting left out …]\n${all.slice(-half)}`;
}
