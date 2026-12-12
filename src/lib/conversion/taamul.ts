/**
 * The Taamul layer around DeepMost's sales-conversion model (migration
 * 387, docs/conversion-chance.md). Pure: no I/O.
 *
 * The model was trained on English SaaS sales chats and takes a fixed
 * input, so it is used as it is; this file decides what it is shown (the
 * chat's last turns, redacted, Arabic turns in English) and how its
 * estimate is moved by what Taamul knows about the customer's progress
 * toward bank finance: the chat tag's bank, documents, the case stage,
 * silence, opt-out. The numbers are in `constants.ts`.
 */
import { redactForProvider } from '@/lib/ai/redact-input';
import { hasArabicText } from '@/lib/translate/detect';
import type { ContentType, SenderType } from '@/types';

import {
  ADJUSTMENTS,
  CONVERSION_MAX_MESSAGE_CHARS,
  CONVERSION_MAX_TURNS,
  QUIET_DAYS,
  UNANSWERED_DAYS,
  type ConversionBand,
} from './constants';
import { bandOf, type ConversionFactor, type ConversionTurn } from './view';

/** The columns of `messages` the transcript is built from. */
export interface TranscriptMessage {
  id: string;
  sender_type: SenderType;
  content_type: ContentType;
  content_text: string | null;
  created_at: string;
}

export interface TranscriptTurn {
  speaker: 'customer' | 'sales_rep';
  message: string;
}

const MEDIA_PLACEHOLDER: Partial<Record<ContentType, string>> = {
  image: '[photo]',
  video: '[video]',
  document: '[document]',
  audio: '[voice note]',
  location: '[location]',
  contacts: '[contact card]',
};

/**
 * What a message says, as the model reads it. A photo or video keeps its
 * caption after the placeholder; a document never shows its file name
 * (it can name the customer); a template or button reply its text.
 */
export function messageText(m: TranscriptMessage): string {
  const text = (m.content_text ?? '').trim();
  switch (m.content_type) {
    case 'text':
      return text;
    case 'image':
    case 'video':
      return text
        ? `${MEDIA_PLACEHOLDER[m.content_type]} ${text}`
        : MEDIA_PLACEHOLDER[m.content_type]!;
    case 'document':
    case 'audio':
    case 'location':
    case 'contacts':
      return MEDIA_PLACEHOLDER[m.content_type]!;
    case 'template':
      return text || '[template message]';
    case 'interactive':
      return text || '[button reply]';
    default: {
      // A kind added later says nothing until it is mapped here.
      const unmapped: never = m.content_type;
      void unmapped;
      return '';
    }
  }
}

/** Customer → `customer`; a person or the bot on our side → `sales_rep`. */
export function speakerOf(sender: SenderType): TranscriptTurn['speaker'] {
  return sender === 'customer' ? 'customer' : 'sales_rep';
}

/**
 * The messages that become turns: oldest first, the last
 * CONVERSION_MAX_TURNS with something to say. Notes never reach here
 * (they are not in `messages`, 241).
 */
export function pickTurns(
  messages: readonly TranscriptMessage[]
): TranscriptMessage[] {
  return [...messages]
    .sort((a, b) =>
      a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0
    )
    .filter((m) => messageText(m) !== '')
    .slice(-CONVERSION_MAX_TURNS);
}

/**
 * The kinds whose text is the message: a text, a photo's or video's
 * caption, a template's or button reply's wording. Every other kind
 * (document, voice note, location, contact card) is only its placeholder,
 * in any language: its text is never translated or sent.
 */
const TEXT_KINDS: ReadonlySet<ContentType> = new Set<ContentType>([
  'text',
  'image',
  'video',
  'template',
  'interactive',
]);

/**
 * Whether a turn is translated before scoring: a text kind, by the same
 * test as the inbox's Translate link (at least two Arabic letters, 30% of
 * them).
 */
export function needsTranslation(m: TranscriptMessage): boolean {
  return TEXT_KINDS.has(m.content_type) && hasArabicText(m.content_text ?? '');
}

/** What an Arabic turn with no English becomes: never its raw text. */
export const ARABIC_PLACEHOLDER = '[message in Arabic]';

/**
 * Total characters sent (the sidecar embeds the whole chat in one
 * `text-embedding-3-large` call, 8,191 tokens): the oldest turns are
 * dropped first, the last turn is always kept.
 */
export const CONVERSION_MAX_TOTAL_CHARS = 24_000;

/** Drops the oldest turns until the total fits; keeps the last turn. */
export function capTranscript(
  turns: readonly TranscriptTurn[],
  maxChars = CONVERSION_MAX_TOTAL_CHARS
): TranscriptTurn[] {
  let total = 0;
  let from = turns.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    const next = total + turns[i]!.message.length;
    if (next > maxChars && i < turns.length - 1) break;
    total = next;
    from = i;
  }
  return turns.slice(from);
}

/**
 * The turns as sent to the sidecar: English where a translation is known
 * (by message id); an Arabic turn without one is ARABIC_PLACEHOLDER (a
 * caption: just the media placeholder); every turn masked
 * (`redactForProvider`: Emirates ID, card, IBAN, account, passport, OTP,
 * phone, e-mail), clipped, and the whole capped (`capTranscript`).
 */
export function buildTranscript(
  messages: readonly TranscriptMessage[],
  english: ReadonlyMap<string, string> = new Map()
): TranscriptTurn[] {
  const turns = messages.map((m) => {
    let text = messageText(m);
    if (needsTranslation(m)) {
      const translated = english.get(m.id);
      const media =
        m.content_type === 'image' || m.content_type === 'video'
          ? MEDIA_PLACEHOLDER[m.content_type]!
          : null;
      text = translated
        ? media
          ? `${media} ${translated}`
          : translated
        : (media ?? ARABIC_PLACEHOLDER);
    }
    return {
      speaker: speakerOf(m.sender_type),
      message: redactForProvider(text).slice(0, CONVERSION_MAX_MESSAGE_CHARS),
    };
  });
  return capTranscript(turns);
}

// ------------------------------------------------------------------
// Signals from the CRM
// ------------------------------------------------------------------

export type CaseState =
  'approved' | 'submitted' | 'presub' | 'declined' | 'withdrawn';

const PRESUB = new Set(['Interested', 'Data collection', 'Review']);

/** One case of the customer (all of the workspace's, one fixed rule). */
export interface CaseRow {
  id: string;
  stage: string;
  outcome: string | null;
  closed_at: string | null;
}

/**
 * A closed case (`closed_at`) counts by its outcome, an open one by its
 * stage. Since 423 Approved is an open stage, waiting to be funded: it is
 * still "a case the bank approved" (the operator table's row, as before
 * 423). The win closes at Funded with outcome Approved, as a legacy
 * approval closed at Approved kept. Unfunded (approved, never funded)
 * counts as declined, the operator table's closest row.
 */
function caseStateOne(c: CaseRow): CaseState | null {
  if (c.closed_at !== null) {
    if (c.outcome === 'Approved') return 'approved';
    if (c.outcome === 'Declined' || c.outcome === 'Unfunded') return 'declined';
    if (c.outcome === 'Withdrawn') return 'withdrawn';
    return null; // closed with no outcome
  }
  if (PRESUB.has(c.stage)) return 'presub';
  if (c.stage === 'Approved') return 'approved';
  // Submitted and every later bank stage, a bank's own stages included.
  return 'submitted';
}

const CASE_RANK: Record<CaseState, number> = {
  approved: 4,
  submitted: 3,
  presub: 2,
  declined: 1,
  withdrawn: 0,
};

/**
 * The customer's furthest case: approved › open with a bank › a lead ›
 * declined › withdrawn. A declined case counts only when nothing better
 * is open (a customer declined by one bank may be with another).
 */
export function caseStateOf(cases: readonly CaseRow[]): CaseState | null {
  return furthestCase(cases)?.state ?? null;
}

/** The furthest case and its id (the first of equals, in the given order). */
export function furthestCase(
  cases: readonly CaseRow[]
): { state: CaseState; id: string } | null {
  let best: { state: CaseState; id: string } | null = null;
  for (const c of cases) {
    const s = caseStateOne(c);
    if (s && (best === null || CASE_RANK[s] > CASE_RANK[best.state]))
      best = { state: s, id: c.id };
  }
  return best;
}

/** Case states that set a floor or cap: the score then shows the case. */
export function caseSetsFactor(state: CaseState | null): boolean {
  return state !== null && state !== 'presub';
}

export interface TaamulSignals {
  optedOut: boolean;
  doNotContact: boolean;
  /** The chat carries a sub-tag (Interested › the bank chosen). */
  bankChosen: boolean;
  /** Documents the customer sent in this chat. */
  documents: number;
  caseState: CaseState | null;
  /** The case the state came from, when it sets a floor or cap. */
  caseId: string | null;
  /** The newest customer message, ISO; null when the customer never wrote. */
  lastCustomerAt: string | null;
  /** The newest message of ours (agent or bot), ISO. */
  lastOursAt: string | null;
}

/** When the customer and we last wrote, from the chat's messages. */
export function lastMessages(messages: readonly TranscriptMessage[]): {
  lastCustomerAt: string | null;
  lastOursAt: string | null;
} {
  let lastCustomerAt: string | null = null;
  let lastOursAt: string | null = null;
  for (const m of messages) {
    if (m.sender_type === 'customer') {
      if (!lastCustomerAt || m.created_at > lastCustomerAt)
        lastCustomerAt = m.created_at;
    } else if (!lastOursAt || m.created_at > lastOursAt) {
      lastOursAt = m.created_at;
    }
  }
  return { lastCustomerAt, lastOursAt };
}

const DAY_MS = 86_400_000;

function daysSince(iso: string, now: Date): number {
  const t = Date.parse(iso);
  return Number.isFinite(t)
    ? Math.max(0, Math.floor((now.getTime() - t) / DAY_MS))
    : 0;
}

// ------------------------------------------------------------------
// The blend
// ------------------------------------------------------------------

export interface Blended {
  modelPercent: number;
  taamulPercent: number;
  band: ConversionBand;
  factors: ConversionFactor[];
}

/**
 * The model's probability moved by the Taamul evidence (ADJUSTMENTS):
 * points first, then the highest floor, then the lowest cap, clamped to
 * 0–100. Every factor that applied is listed with what it changed.
 */
export function blend(
  modelProbability: number,
  s: TaamulSignals,
  now: Date
): Blended {
  const p = Number.isFinite(modelProbability)
    ? Math.min(1, Math.max(0, modelProbability))
    : 0;
  const modelPercent = Math.round(p * 100);
  const factors: ConversionFactor[] = [];
  let chance = modelPercent;

  const points = (
    code: ConversionFactor['code'],
    value: number,
    extra: Partial<ConversionFactor> = {}
  ) => {
    const next = Math.min(100, Math.max(0, chance + value));
    factors.push({
      code,
      kind: 'points',
      value,
      applied: next - chance,
      ...extra,
    });
    chance = next;
  };

  if (s.documents >= 1)
    points('documents', ADJUSTMENTS.documents, { count: s.documents });
  if (s.bankChosen) points('bank_chosen', ADJUSTMENTS.bankChosen);
  const quietDays = s.lastCustomerAt ? daysSince(s.lastCustomerAt, now) : null;
  if (quietDays !== null && quietDays >= QUIET_DAYS) {
    points('quiet', ADJUSTMENTS.quiet, { days: quietDays });
  } else if (
    s.lastOursAt &&
    (!s.lastCustomerAt || s.lastOursAt > s.lastCustomerAt)
  ) {
    const waiting = daysSince(s.lastOursAt, now);
    if (waiting >= UNANSWERED_DAYS)
      points('unanswered', ADJUSTMENTS.unanswered, { days: waiting });
  }

  const floors: [ConversionFactor['code'], number][] = [];
  if (s.caseState === 'approved')
    floors.push(['case_approved', ADJUSTMENTS.approvedFloor]);
  if (s.caseState === 'submitted')
    floors.push(['case_submitted', ADJUSTMENTS.submittedFloor]);
  for (const [code, value] of floors) {
    const next = Math.max(chance, value);
    factors.push({ code, kind: 'floor', value, applied: next - chance });
    chance = next;
  }

  const caps: [ConversionFactor['code'], number][] = [];
  if (s.caseState === 'declined')
    caps.push(['case_declined', ADJUSTMENTS.declinedCap]);
  if (s.caseState === 'withdrawn')
    caps.push(['case_withdrawn', ADJUSTMENTS.withdrawnCap]);
  if (s.optedOut) caps.push(['opted_out', ADJUSTMENTS.optedOutCap]);
  if (s.doNotContact)
    caps.push(['do_not_contact', ADJUSTMENTS.doNotContactCap]);
  // Highest cap first, so each later (lower) one shows what it took off.
  caps.sort((a, b) => b[1] - a[1]);
  for (const [code, value] of caps) {
    const next = Math.min(chance, value);
    factors.push({ code, kind: 'cap', value, applied: next - chance });
    chance = next;
  }

  const taamulPercent = Math.round(Math.min(100, Math.max(0, chance)));
  return { modelPercent, taamulPercent, band: bandOf(taamulPercent), factors };
}

/** The sidecar's per-turn list, kept as stored (no text). */
export function storedTurns(
  turns: readonly ConversionTurn[]
): ConversionTurn[] {
  return turns.map((t) => ({
    turn: t.turn,
    speaker: t.speaker,
    probability: Math.round(t.probability * 10_000) / 10_000,
  }));
}
