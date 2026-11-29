/**
 * The Copilot's conversation as the /reports/copilot screen shows it,
 * folded from the agent's session stream (Eve's NDJSON, stream version
 * 27). Pure: the screen feeds it each parsed line, so the fold is tested
 * without a network.
 *
 * Lines:
 *   {"at": …, "facts": [ {type, data, scope?}, … ]}   stored facts
 *   {"progress": {type: "content.delta", data}}        stored progress
 *   {"$eve": "heartbeat" | "stream.lease-ended" | …}    transport only
 * Every stored line (facts or progress) advances `nextIndex`, the
 * `startIndex` a reconnect resumes from.
 */

export interface CopilotMessage {
  /** The content part id, or the delivery for a person's message. */
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** The agent's words between tool calls, not its answer. */
  narration?: boolean;
}

export interface CopilotView {
  nextIndex: number;
  messages: CopilotMessage[];
  /** Reply text still arriving, by content part. */
  live: Record<string, string>;
  /** Parts known to be something other than text (reasoning, results). */
  hidden: string[];
  working: boolean;
  /** The tool the agent is calling, e.g. "taamul__listContacts". */
  activity: string | null;
  error: string | null;
  ended: boolean;
  /** The stream said to reconnect (lease ended) or finished. */
  transport: 'open' | 'lease-ended' | 'ended';
}

export const emptyCopilotView = (): CopilotView => ({
  nextIndex: 0,
  messages: [],
  live: {},
  hidden: [],
  working: false,
  activity: null,
  error: null,
  ended: false,
  transport: 'open',
});

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : null);

function errorCode(data: Obj): string {
  const e = isObj(data.error) ? data.error : null;
  return str(e?.code) ?? 'FAILED';
}

function applyFact(v: CopilotView, fact: Obj): void {
  const type = str(fact.type);
  const data = isObj(fact.data) ? fact.data : {};
  switch (type) {
    case 'delivery.consumed': {
      const parts = Array.isArray(data.parts) ? data.parts : [];
      const text = parts
        .flatMap((p) =>
          isObj(p) && p.kind === 'text' && typeof p.text === 'string'
            ? [p.text]
            : []
        )
        .join('\n')
        .trim();
      const id = str(data.deliveryId) ?? `u${v.messages.length}`;
      if (text && !v.messages.some((m) => m.id === id))
        v.messages.push({ id, role: 'user', text });
      v.working = true;
      return;
    }
    case 'turn.started':
      v.working = true;
      v.error = null;
      return;
    case 'call.requested': {
      const cap = isObj(data.capability) ? data.capability : {};
      if (cap.kind === 'tool' || cap.kind === 'agent' || cap.kind === 'skill')
        v.activity = str(cap.label) ?? str(cap.name);
      return;
    }
    case 'content.completed': {
      const partId = str(data.partId);
      if (!partId) return;
      delete v.live[partId];
      if (
        data.kind !== 'text' ||
        data.interrupted === true ||
        typeof data.value !== 'string' ||
        !data.value.trim()
      )
        return;
      if (v.messages.some((m) => m.id === partId)) return;
      v.messages.push({
        id: partId,
        role: 'assistant',
        text: data.value,
        ...(data.phase === 'narration' ? { narration: true } : {}),
      });
      return;
    }
    case 'turn.paused':
      v.working = false;
      v.activity = null;
      return;
    case 'turn.settled':
      v.working = false;
      v.activity = null;
      v.live = {};
      if (data.outcome === 'failed') v.error = errorCode(data);
      return;
    case 'session.ended':
      v.working = false;
      v.activity = null;
      v.live = {};
      v.ended = true;
      if (data.outcome === 'failed') v.error = errorCode(data);
      return;
    default:
      return;
  }
}

function applyDelta(v: CopilotView, data: Obj): void {
  const partId = str(data.partId);
  const delta = str(data.delta);
  if (!partId || delta === null) return;
  if (data.kind !== undefined && data.kind !== 'text') {
    if (!v.hidden.includes(partId)) v.hidden.push(partId);
    return;
  }
  if (v.hidden.includes(partId)) return;
  v.live[partId] = (v.live[partId] ?? '') + delta;
}

/** One parsed NDJSON line folded in; returns a new view. */
export function foldCopilotLine(prev: CopilotView, line: unknown): CopilotView {
  if (!isObj(line)) return prev;
  if (typeof line.$eve === 'string') {
    if (line.$eve === 'stream.lease-ended')
      return { ...prev, transport: 'lease-ended' };
    if (line.$eve === 'stream.ended') return { ...prev, transport: 'ended' };
    return prev;
  }
  const v: CopilotView = {
    ...prev,
    messages: [...prev.messages],
    live: { ...prev.live },
    hidden: [...prev.hidden],
  };
  if (Array.isArray(line.facts) && typeof line.at === 'string') {
    v.nextIndex += 1;
    for (const fact of line.facts) if (isObj(fact)) applyFact(v, fact);
    return v;
  }
  if (isObj(line.progress)) {
    v.nextIndex += 1;
    if (line.progress.type === 'content.delta' && isObj(line.progress.data))
      applyDelta(v, line.progress.data);
    return v;
  }
  return prev;
}

/** Splits NDJSON text into parsed lines, keeping an unfinished tail. */
export function splitNdjson(buffer: string): {
  lines: unknown[];
  rest: string;
} {
  const parts = buffer.split('\n');
  const rest = parts.pop() ?? '';
  const lines: unknown[] = [];
  for (const raw of parts) {
    const t = raw.trim();
    if (!t) continue;
    try {
      lines.push(JSON.parse(t));
    } catch {
      // A line the agent could not have meant; skip it.
    }
  }
  return { lines, rest };
}

export const COPILOT_MESSAGE_MAX = 4000;

/** A person's message as the proxy accepts it, else null. */
export function copilotMessage(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && t.length <= COPILOT_MESSAGE_MAX ? t : null;
}
