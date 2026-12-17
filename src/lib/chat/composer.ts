/**
 * The team-chat composer's pure logic (no DOM, no I/O): readable
 * mentions in the input ("@Sara Ahmed") and the <@uuid> tokens
 * chat_post_message (087) records, the mention popover's candidates,
 * per-channel drafts, attachment chips, the body the RPC accepts and
 * the gate that mirrors chat_assert_can_write.
 */
import { DRAFT_KEY_PREFIX } from '@/lib/browser-storage-sweep';
import type { ChatErrorKey } from './errors';
import { formatMention, isUuid, mentionQueryAt } from './mentions';
import type { BroadcastKind, Channel, ChannelKind, ChatPerson } from './types';
import { CHAT_FILE_MAX_BYTES, CHAT_MAX_ATTACHMENTS } from './uploads';

/** internal_messages_body_len: 1–8000 characters (char_length, i.e. code points). */
export const CHAT_BODY_MAX = 8000;

/** One person picked from the popover; `label` is what follows the '@' in the input. */
export interface PickedMention {
  userId: string;
  label: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * A label's boundaries: no letter or digit right before the '@' or
 * right after the label, past a run of format markers ('*', '_', '~',
 * '`', what applyFormat wraps with) that may sit there. Italic's '_' is
 * a word character, so "_hi @Sara Ahmed_" needs the run allowed, while
 * "mail@Sara", "a_@Sara" and "@Sara_x" (the run touches a letter) stay
 * plain text, as do "@Sara Ahmedi" and "x@Sara".
 */
const LABEL_BEFORE = '(?<![\\p{L}\\p{N}][*_~`]*)';
const LABEL_AFTER = '(?![*_~`]*[\\p{L}\\p{N}])';
const labelPattern = (labels: readonly string[]): RegExp =>
  new RegExp(
    `${LABEL_BEFORE}@(${labels.map(escapeRe).join('|')})${LABEL_AFTER}`,
    'gu'
  );
const USER_TOKEN =
  /<@([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})>/g;

/** Character count as Postgres's char_length sees it. */
export const bodyLength = (s: string): number => [...s].length;

/**
 * The label a pick gets: the person's name, unless a DIFFERENT picked
 * person already shows that name, then "Name (2)", "Name (3)" … so
 * every label in the draft names exactly one person. Picking the same
 * person again reuses their label.
 */
export function mentionLabel(
  name: string,
  userId: string,
  picked: readonly PickedMention[]
): string {
  const id = userId.toLowerCase();
  const mine = picked.find((p) => p.userId === id);
  if (mine) return mine.label;
  const base = name.trim().replace(/\s+/g, ' ');
  const taken = new Set(picked.map((p) => p.label));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const label = `${base} (${n})`;
    if (!taken.has(label)) return label;
  }
}

/** `picked` plus one person (once per person). */
export function withPick(
  picked: readonly PickedMention[],
  pick: PickedMention
): PickedMention[] {
  const p = { userId: pick.userId.toLowerCase(), label: pick.label };
  return picked.some((x) => x.userId === p.userId)
    ? [...picked]
    : [...picked, p];
}

/**
 * The text as it is sent: every exact "@<label>" of a picked person
 * becomes their <@uuid> token. A match needs no letter or digit right
 * before the '@' or right after the label (format markers between are
 * allowed, see LABEL_BEFORE), and the longest label
 * wins ("@Sara Ahmed" over "@Sara"). A label the user edited ("@Sara
 * Ahme") or whose '@' they deleted is left as plain text.
 */
export function serializeDraft(
  text: string,
  picked: readonly PickedMention[]
): string {
  const byLabel = new Map<string, string>();
  for (const p of picked)
    if (p.label && isUuid(p.userId) && !byLabel.has(p.label))
      byLabel.set(p.label, p.userId);
  if (byLabel.size === 0) return text;
  const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length);
  return text.replace(labelPattern(labels), (_, label: string) =>
    formatMention(byLabel.get(label) as string)
  );
}

/**
 * Where each picked person's "@label" sits in `text`, as [start, end)
 * ranges, matched exactly as serializeDraft matches them.
 */
export function pickedLabelRanges(
  text: string,
  picked: readonly PickedMention[]
): [number, number][] {
  const labels = [
    ...new Set(picked.filter((p) => p.label).map((p) => p.label)),
  ].sort((a, b) => b.length - a.length);
  if (!labels.length) return [];
  return [...text.matchAll(labelPattern(labels))].map((m) => [
    m.index,
    m.index + m[0].length,
  ]);
}

/**
 * A stored body back to editable text: known people's tokens become
 * "@Name" picks, and so does a person not in the list, under
 * `unknownName`. With serializeDraft this round-trips the body.
 */
export function deserializeBody(
  body: string,
  people: ReadonlyMap<string, Pick<ChatPerson, 'fullName'>>,
  unknownName: string
): { text: string; picked: PickedMention[] } {
  let picked: PickedMention[] = [];
  const text = body.replace(USER_TOKEN, (_, id: string) => {
    const userId = id.toLowerCase();
    const name = people.get(userId)?.fullName?.trim() || unknownName;
    const label = mentionLabel(name, userId, picked);
    picked = withPick(picked, { userId, label });
    return `@${label}`;
  });
  return { text, picked };
}

/**
 * Replaces the '@query' typed before the caret with `insert` (e.g.
 * "@Sara Ahmed") and a space; returns the new text and the caret after
 * that space.
 */
export function insertAtMention(
  text: string,
  caret: number,
  insert: string
): { text: string; caret: number } {
  const at = Math.max(0, Math.min(caret, text.length));
  const q = mentionQueryAt(text, at);
  const start = q ? q.start : at;
  const lead = !q && start > 0 && !/\s/u.test(text[start - 1]) ? ' ' : '';
  const rest = text.slice(at);
  const token = lead + insert + (rest.startsWith(' ') ? '' : ' ');
  return {
    text: text.slice(0, start) + token + rest,
    caret: start + lead.length + insert.length + 1,
  };
}

export type MentionCandidate =
  | { type: 'person'; person: ChatPerson; name: string }
  | { type: 'broadcast'; kind: BroadcastKind };

/**
 * Whom '@' offers in a channel, as user ids; null is everyone listed,
 * and the channel's own members (mentionCandidates). In a DM
 * only the people in it: a mention reaches nobody else there, and the
 * list would show a person the colleagues the workspace's message rules
 * (143) keep from them. Nobody while the channel is not known.
 */
export function mentionScope(
  channel: Pick<Channel, 'kind' | 'dmMemberIds'> | null | undefined
): readonly string[] | null {
  if (!channel) return [];
  return channel.kind === 'dm' ? channel.dmMemberIds : null;
}

/**
 * The popover's list for '@query': named, active people whose name (or
 * a word of it) starts with the query, name-prefix matches first, then
 * @channel / @here when `broadcasts` (team and private channels). `only`
 * (mentionScope) narrows the people; null is everyone listed (449) and
 * `members`, who share the channel though the viewer may not see them
 * elsewhere.
 */
export function mentionCandidates(
  people: readonly ChatPerson[],
  query: string,
  opts: {
    broadcasts: boolean;
    only: readonly string[] | null;
    members?: readonly string[];
    limit?: number;
  }
): MentionCandidate[] {
  const q = query.toLowerCase();
  const only = opts.only && new Set(opts.only.map((id) => id.toLowerCase()));
  const members = new Set(opts.members?.map((id) => id.toLowerCase()));
  const ranked: { c: MentionCandidate & { type: 'person' }; rank: number }[] =
    [];
  for (const person of people) {
    if (person.deactivated) continue;
    const id = person.userId.toLowerCase();
    if (only ? !only.has(id) : !person.listed && !members.has(id)) continue;
    const name = person.fullName?.trim().replace(/\s+/g, ' ');
    if (!name) continue;
    const lower = name.toLowerCase();
    const rank = lower.startsWith(q)
      ? 0
      : lower.split(' ').some((w) => w.startsWith(q))
        ? 1
        : -1;
    if (rank >= 0) ranked.push({ c: { type: 'person', person, name }, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.c.name.localeCompare(b.c.name));
  const out: MentionCandidate[] = ranked
    .slice(0, opts.limit ?? 8)
    .map((r) => r.c);
  if (opts.broadcasts)
    for (const kind of ['channel', 'here'] as const)
      if (kind.startsWith(q)) out.push({ type: 'broadcast', kind });
  return out;
}

// ---------- drafts ----------

export interface ComposerDraft {
  text: string;
  picked: PickedMention[];
}

/**
 * Per user as well as per channel: localStorage is shared by every login
 * on a browser. `sweepPerUserBrowserStorage` removes these on sign-out.
 */
export const draftStorageKey = (
  userId: string,
  channelId: string,
  threadRootId?: string | null
): string =>
  `${DRAFT_KEY_PREFIX}${userId.toLowerCase()}.${channelId.toLowerCase()}${
    threadRootId ? `.${threadRootId.toLowerCase()}` : ''
  }`;

/** JSON for localStorage; null when there is nothing worth keeping. */
export function encodeDraft(d: ComposerDraft): string | null {
  if (!d.text.trim()) return null;
  const label = (p: PickedMention) => d.text.includes(`@${p.label}`);
  return JSON.stringify({ text: d.text, picked: d.picked.filter(label) });
}

/** Tolerant: anything unreadable is an empty draft. */
export function decodeDraft(raw: string | null | undefined): ComposerDraft {
  const empty = { text: '', picked: [] };
  if (!raw) return empty;
  try {
    const v = JSON.parse(raw) as { text?: unknown; picked?: unknown };
    if (typeof v?.text !== 'string') return empty;
    const picked = Array.isArray(v.picked)
      ? v.picked.flatMap((p: unknown) => {
          const { userId, label } = (p ?? {}) as Record<string, unknown>;
          return isUuid(userId) && typeof label === 'string' && label
            ? [{ userId: userId.toLowerCase(), label }]
            : [];
        })
      : [];
    return { text: v.text, picked };
  } catch {
    return empty;
  }
}

/**
 * The draft left once a send of `sent` succeeded, given the draft as it
 * is NOW (the input stays live while the post is in flight). Unchanged:
 * empty. Typed on after the sent text: only the addition, its leading
 * newline/space trimmed. Anything else (edited, replaced, or a longer
 * word that only begins like it): untouched, since what is there was
 * never sent.
 */
export function draftAfterSend(
  current: ComposerDraft,
  sent: ComposerDraft
): ComposerDraft {
  if (!current.text.startsWith(sent.text)) return current;
  const tail = current.text.slice(sent.text.length);
  if (/^\S/.test(tail) && /\S$/.test(sent.text)) return current;
  const rest = tail.replace(/^\s+/, '');
  return rest
    ? { text: rest, picked: current.picked }
    : { text: '', picked: [] };
}

/**
 * What a server refusal was about. A refusal (removed, archived, posting
 * rule) is kept while it holds; when this changes the channel is not
 * what was refused, and the composer asks again rather than stay shut.
 */
export function refusalScope(
  channel: {
    membership: unknown;
    archivedAt: string | null;
    posting: unknown;
  } | null,
  block: ComposerBlock | null
): string {
  return JSON.stringify([
    !!channel?.membership,
    channel?.archivedAt ?? null,
    channel?.posting ?? null,
    block,
  ]);
}

/** The chips left once a send succeeded: only those that were sent go. */
export function chipsAfterSend<T extends { id: string }>(
  current: readonly T[],
  sentIds: ReadonlySet<string>
): T[] {
  return current.filter((c) => !sentIds.has(c.id));
}

// ---------- body and files ----------

/** The files that fit: none over 25 MB, at most 10 in all; `rejected` names why some did not. */
export function acceptFiles<T extends { name: string; size: number }>(
  currentCount: number,
  incoming: readonly T[]
): { accepted: T[]; rejected: ChatErrorKey | null } {
  const small = incoming.filter((f) => f.size <= CHAT_FILE_MAX_BYTES);
  const room = Math.max(0, CHAT_MAX_ATTACHMENTS - currentCount);
  const accepted = small.slice(0, room);
  const rejected: ChatErrorKey | null =
    small.length < incoming.length
      ? 'fileTooLarge'
      : accepted.length < small.length
        ? 'tooManyFiles'
        : null;
  return { accepted, rejected };
}

/** The body of a message that is only files: their names, within the limit. */
export function filesOnlyBody(names: readonly string[]): string {
  const joined = names
    .map((n) => n.trim())
    .filter(Boolean)
    .join(', ');
  return [...(joined || 'file')].slice(0, CHAT_BODY_MAX).join('');
}

export type ComposedBody =
  { ok: true; body: string } | { ok: false; reason: 'empty' | 'bodyLength' };

/** What Send posts: the serialized text, else the file names; never blank or over 8000. */
export function composeBody(
  text: string,
  picked: readonly PickedMention[],
  fileNames: readonly string[]
): ComposedBody {
  const body = serializeDraft(text, picked).trim();
  if (body)
    return bodyLength(body) > CHAT_BODY_MAX
      ? { ok: false, reason: 'bodyLength' }
      : { ok: true, body };
  return fileNames.length
    ? { ok: true, body: filesOnlyBody(fileNames) }
    : { ok: false, reason: 'empty' };
}

// ---------- who may post ----------

export type ComposerBlock =
  | 'disabled'
  | 'archived'
  | 'guestNotes'
  | 'guestPrivateOnly'
  | 'notMember'
  /** 160: a posting timeout on the viewer (chat_channel_restrictions). */
  | 'restricted'
  /** 157: the channel's posting rule is admins-only (top-level posts). */
  | 'postingRestricted'
  /** 157: the channel's thread-reply rule is admins-only (thread composer). */
  | 'repliesRestricted'
  /** 159: the viewer is outside the team channel's audience. */
  | 'outsideAudience';

/**
 * Why the composer is replaced by a notice, in chat_assert_can_write's
 * order (087); null = may post. A bank guest posts only in private
 * channels they belong to (never a deal room's Team notes); anyone else
 * joins a team channel by posting.
 */
export function composerBlock(i: {
  kind: ChannelKind;
  archived: boolean;
  member: boolean;
  bankGuest: boolean;
  chatEnabled: boolean;
  /** The viewer's own posting timeout is still in force (160). */
  restricted?: boolean;
}): ComposerBlock | null {
  if (!i.chatEnabled) return 'disabled';
  if (i.archived) return 'archived';
  if (i.bankGuest && i.kind === 'deal_room') return 'guestNotes';
  if (i.bankGuest && i.kind !== 'private') return 'guestPrivateOnly';
  if (!i.member && i.kind !== 'team') return 'notMember';
  if (i.restricted) return 'restricted';
  return null;
}

/**
 * A refused post whose reason holds for every later post too. (The
 * posting rules, 157's postingRestricted / repliesRestricted, are judged
 * ahead of a send by postingBlock in composer-gating.ts.)
 */
export function blockFromError(key: ChatErrorKey): ComposerBlock | null {
  switch (key) {
    case 'disabled':
      return 'disabled';
    case 'archived':
      return 'archived';
    case 'notChannelMember':
      return 'notMember';
    case 'restrictedPosting':
      return 'restricted';
    case 'postingRestricted':
      return 'postingRestricted';
    case 'repliesRestricted':
      return 'repliesRestricted';
    case 'outsideAudience':
      return 'outsideAudience';
    default:
      return null;
  }
}
