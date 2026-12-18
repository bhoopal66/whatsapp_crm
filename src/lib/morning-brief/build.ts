/**
 * Builds one person's morning brief (453) as the service role, for the
 * 9:00 run and for "Make my brief now". Every read names the person:
 * their chats through `morning_brief_chats` (only chats they can open),
 * their own open reminders, the events they organise or accepted and the
 * meetings they host or are invited to. The AI step (summarize.ts) reads
 * the messages of the most urgent chats; it fails closed.
 *
 * Never logs a name, a number or a message. Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAiConfig } from '@/lib/ai/config';
import { aiRequestTimeoutMs } from '@/lib/ai/defaults';
import { generateReply } from '@/lib/ai/generate';
import { AiError, type AiConfig } from '@/lib/ai/types';
import { logAiUsage } from '@/lib/ai/usage';
import {
  buildFeed,
  type FeedAttendeeRow,
  type FeedEventRow,
  type FeedMeetingRow,
} from '@/lib/calendar/feed';
import { fromFloating } from '@/lib/calendar/recurrence';

import { classifyBrief } from './classify';
import { morningBriefEnabled } from './settings';
import { voiceNoteTexts, withVoiceText, type VoiceRow } from './voice-notes';
import {
  applySummaries,
  BRIEF_PURPOSE,
  BRIEF_SYSTEM_PROMPT,
  BRIEF_USAGE_MODE,
  buildSummaryPrompt,
  parseSummaries,
  pickForSummary,
  type ChatForSummary,
} from './summarize';
import {
  BRIEF_RULES,
  type BriefChatFacts,
  type BriefItem,
  type BriefTaskFacts,
  type BuiltBrief,
  type TodayEntry,
} from './types';

const EVENT_COLUMNS =
  'id, created_by, title, location, start_at, end_at, all_day, time_zone, color, rrule, exdates, status';
const MEETING_COLUMNS =
  'id, title, scheduled_start, scheduled_end, host_user_id, status';
const DAY_MS = 86_400_000;
const SUMMARY_MAX_TOKENS = 2_000;
const SUMMARY_TIMEOUT_MS = 60_000;

export interface BuildBriefArgs {
  accountId: string;
  userId: string;
  /** The workspace day, 'YYYY-MM-DD'. */
  localDate: string;
  zone: string;
  now: Date;
}

export interface BuildBriefDeps {
  loadConfig: (
    db: SupabaseClient,
    accountId: string
  ) => Promise<AiConfig | null>;
  generate: typeof generateReply;
  logUsage: typeof logAiUsage;
  voiceTexts: typeof voiceNoteTexts;
  /** The workspace's switch: voice notes are read only while it is on. */
  enabled: typeof morningBriefEnabled;
}

/** New voice notes transcribed for one brief (voice-notes.ts). */
export const BRIEF_VOICE_NEW_MAX = 6;

const defaultDeps: BuildBriefDeps = {
  loadConfig: (db, accountId) =>
    loadAiConfig(db, accountId, { requireActive: true }),
  generate: generateReply,
  logUsage: logAiUsage,
  voiceTexts: (db, input) => voiceNoteTexts(db, input),
  enabled: morningBriefEnabled,
};

/** The instants the workspace day starts and ends. */
export function dayBounds(
  localDate: string,
  zone: string
): { from: number; to: number } {
  const [y, m, d] = localDate.split('-').map(Number);
  const from = fromFloating(Date.UTC(y, m - 1, d), zone);
  const to = fromFloating(Date.UTC(y, m - 1, d) + DAY_MS, zone);
  return { from, to };
}

async function loadChats(
  admin: SupabaseClient,
  a: BuildBriefArgs
): Promise<BriefChatFacts[]> {
  const since = new Date(a.now.getTime() - BRIEF_RULES.windowHours * 3_600_000);
  const { data, error } = await admin.rpc('morning_brief_chats', {
    p_account: a.accountId,
    p_user: a.userId,
    p_since: since.toISOString(),
  });
  if (error)
    throw new Error(
      `morning_brief_chats failed: ${error.code ?? error.message}`
    );
  return Array.isArray(data) ? (data as BriefChatFacts[]) : [];
}

async function loadOverdueTasks(
  admin: SupabaseClient,
  a: BuildBriefArgs
): Promise<BriefTaskFacts[]> {
  const { data, error } = await admin
    .from('tasks')
    .select('id, title, due_at, conversation_id, contact_id')
    .eq('account_id', a.accountId)
    .eq('assigned_to', a.userId)
    .eq('status', 'open')
    .not('due_at', 'is', null)
    .lt('due_at', a.now.toISOString())
    .order('due_at', { ascending: true })
    .limit(50);
  if (error)
    throw new Error(`tasks read failed: ${error.code ?? error.message}`);
  return (data ?? []) as BriefTaskFacts[];
}

/** Today's events and meetings of the person, and reminders due today. */
export async function loadToday(
  admin: SupabaseClient,
  a: BuildBriefArgs
): Promise<TodayEntry[]> {
  const { from, to } = dayBounds(a.localDate, a.zone);
  const fromIso = new Date(from).toISOString();
  const toIso = new Date(to).toISOString();
  const eventRange = `and(rrule.not.is.null,or(series_end_at.is.null,series_end_at.gt.${fromIso})),and(start_at.lt.${toIso},end_at.gt.${fromIso})`;
  const [own, invited, hosted, meetingInvites, tasks] = await Promise.all([
    admin
      .from('calendar_events')
      .select(EVENT_COLUMNS)
      .eq('account_id', a.accountId)
      .eq('created_by', a.userId)
      .eq('status', 'confirmed')
      .or(eventRange),
    admin
      .from('calendar_event_attendees')
      .select(`response, calendar_events!inner(${EVENT_COLUMNS})`)
      .eq('account_id', a.accountId)
      .eq('user_id', a.userId)
      .neq('response', 'declined')
      .eq('calendar_events.status', 'confirmed')
      .or(eventRange, { referencedTable: 'calendar_events' }),
    admin
      .from('meetings')
      .select(MEETING_COLUMNS)
      .eq('account_id', a.accountId)
      .eq('host_user_id', a.userId)
      .eq('status', 'scheduled')
      .gte('scheduled_start', fromIso)
      .lt('scheduled_start', toIso),
    admin
      .from('meeting_invitees')
      .select(`meetings!inner(${MEETING_COLUMNS})`)
      .eq('user_id', a.userId)
      .eq('meetings.account_id', a.accountId)
      .eq('meetings.status', 'scheduled')
      .gte('meetings.scheduled_start', fromIso)
      .lt('meetings.scheduled_start', toIso),
    admin
      .from('tasks')
      .select('id, title, due_at, contact_id')
      .eq('account_id', a.accountId)
      .eq('assigned_to', a.userId)
      .eq('status', 'open')
      .gte('due_at', fromIso)
      .lt('due_at', toIso),
  ]);
  for (const r of [own, invited, hosted, meetingInvites, tasks]) {
    if (r.error)
      throw new Error(
        `calendar read failed: ${r.error.code ?? r.error.message}`
      );
  }

  const events = new Map<string, FeedEventRow>();
  const attendeeRows: FeedAttendeeRow[] = [];
  for (const e of (own.data ?? []) as unknown as FeedEventRow[])
    events.set(e.id, e);
  for (const r of (invited.data ?? []) as unknown as {
    response: FeedAttendeeRow['response'];
    calendar_events: FeedEventRow | FeedEventRow[] | null;
  }[]) {
    const e = Array.isArray(r.calendar_events)
      ? r.calendar_events[0]
      : r.calendar_events;
    if (!e) continue;
    events.set(e.id, e);
    attendeeRows.push({
      event_id: e.id,
      user_id: a.userId,
      response: r.response,
    });
  }
  const meetings = new Map<string, FeedMeetingRow>();
  for (const m of (hosted.data ?? []) as unknown as FeedMeetingRow[])
    meetings.set(m.id, m);
  for (const r of (meetingInvites.data ?? []) as unknown as {
    meetings: FeedMeetingRow | FeedMeetingRow[] | null;
  }[]) {
    const m = Array.isArray(r.meetings) ? r.meetings[0] : r.meetings;
    if (m) meetings.set(m.id, m);
  }

  const feed = buildFeed({
    events: [...events.values()],
    attendeeRows,
    meetings: [...meetings.values()],
    tasks: (tasks.data ?? []) as {
      id: string;
      title: string;
      due_at: string | null;
      contact_id: string | null;
    }[],
    me: a.userId,
    fromMs: from,
    toMs: to,
  });
  return feed.map((f) => ({
    id: `${f.kind}:${f.id}`,
    kind: f.kind,
    title: f.title,
    start: f.allDay ? new Date(from).toISOString() : f.start,
    allDay: f.allDay,
    location: f.kind === 'event' ? f.location : null,
  }));
}

async function loadRows(
  admin: SupabaseClient,
  conversationId: string,
  since: string
): Promise<VoiceRow[]> {
  const { data, error } = await admin
    .from('messages')
    .select(
      'id, sender_type, content_type, content_text, media_url, created_at, status'
    )
    .eq('conversation_id', conversationId)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(BRIEF_RULES.aiMessagesPerChat);
  if (error)
    throw new Error(`messages read failed: ${error.code ?? error.message}`);
  return (data ?? []) as VoiceRow[];
}

/** The AI's lines on the most urgent chats; the items as they were on any failure. */
async function summarise(
  admin: SupabaseClient,
  a: BuildBriefArgs,
  items: BriefItem[],
  deps: BuildBriefDeps
): Promise<{ items: BriefItem[]; aiUsed: boolean }> {
  const picked = pickForSummary(items);
  if (picked.length === 0) return { items, aiUsed: false };
  let config: AiConfig | null;
  try {
    config = await deps.loadConfig(admin, a.accountId);
  } catch {
    return { items, aiUsed: false };
  }
  if (!config) return { items, aiUsed: false };

  // A mention may be older than the window: read the chat from there.
  const since = new Date(
    a.now.getTime() - BRIEF_RULES.windowHours * 3_600_000
  ).toISOString();
  let chats: ChatForSummary[];
  try {
    chats = await Promise.all(
      picked.map(async (item, i) => ({
        ref: `c${i + 1}`,
        item,
        rows: await loadRows(
          admin,
          item.conversationId as string,
          item.mentionedAt && item.mentionedAt < since
            ? item.mentionedAt
            : since
        ),
      }))
    );
  } catch {
    return { items, aiUsed: false };
  }
  // What customers said in voice notes, most urgent chats first, one at a
  // time: the speech service is ours and shared by everyone's brief. Only
  // while the brief is on in the workspace (also for a build on demand).
  const hasVoice = chats.some((c) =>
    c.rows.some((r) => (r as VoiceRow).content_type === 'audio')
  );
  const voiceOn = hasVoice && (await deps.enabled(admin, a.accountId));
  let newLeft = BRIEF_VOICE_NEW_MAX;
  for (const chat of voiceOn ? chats : []) {
    const voice = chat.rows.filter(
      (r) => (r as VoiceRow).content_type === 'audio'
    ).length;
    if (voice === 0) continue;
    const texts = await deps.voiceTexts(admin, {
      accountId: a.accountId,
      conversationId: chat.item.conversationId as string,
      rows: chat.rows as VoiceRow[],
      maxNew: newLeft,
    });
    newLeft = Math.max(0, newLeft - texts.size);
    chat.rows = withVoiceText(chat.rows as VoiceRow[], texts);
  }
  const messages = buildSummaryPrompt(chats);
  if (!messages) return { items, aiUsed: false };

  const usageArgs = {
    accountId: a.accountId,
    conversationId: null,
    mode: BRIEF_USAGE_MODE,
    provider: config.provider,
    model: config.model,
  } as const;
  try {
    const out = await deps.generate({
      config,
      systemPrompt: BRIEF_SYSTEM_PROMPT,
      messages,
      purpose: BRIEF_PURPOSE,
      maxTokens: SUMMARY_MAX_TOKENS,
      timeoutMs: Math.max(aiRequestTimeoutMs(), SUMMARY_TIMEOUT_MS),
    });
    await deps
      .logUsage(admin, { ...usageArgs, usage: out.usage })
      .catch(() => undefined);
    const lines = parseSummaries(out.text, new Set(chats.map((c) => c.ref)));
    if (lines.size === 0) return { items, aiUsed: false };
    return { items: applySummaries(items, chats, lines), aiUsed: true };
  } catch (err) {
    // A billed call that failed (cut off, refused) is logged all the same.
    if (err instanceof AiError && err.usage)
      await deps
        .logUsage(admin, { ...usageArgs, usage: err.usage })
        .catch(() => undefined);
    console.warn(
      '[morning-brief] AI step failed:',
      err instanceof AiError ? (err.code ?? 'ai_error') : 'error'
    );
    return { items, aiUsed: false };
  }
}

export async function buildBrief(
  admin: SupabaseClient,
  args: BuildBriefArgs,
  overrides: Partial<BuildBriefDeps> = {}
): Promise<BuiltBrief> {
  const deps = { ...defaultDeps, ...overrides };
  const [chats, tasks, today] = await Promise.all([
    loadChats(admin, args),
    loadOverdueTasks(admin, args),
    loadToday(admin, args),
  ]);
  const classified = classifyBrief({ chats, tasks, now: args.now.getTime() });
  const { items, aiUsed } = await summarise(admin, args, classified, deps);
  const contactIds = [
    ...new Set(items.map((i) => i.contactId).filter((x): x is string => !!x)),
  ];
  return { items, today, contactIds, aiUsed };
}

/** Keeps the brief for the worklist; a rebuild keeps the person's answers. */
export async function storeBrief(
  admin: SupabaseClient,
  args: Pick<BuildBriefArgs, 'accountId' | 'userId' | 'localDate'>,
  brief: BuiltBrief
): Promise<string> {
  const { data, error } = await admin
    .from('morning_briefs')
    .upsert(
      {
        account_id: args.accountId,
        user_id: args.userId,
        local_date: args.localDate,
        built_at: new Date().toISOString(),
        items: brief.items,
        today: brief.today,
        contact_ids: brief.contactIds,
        ai_used: brief.aiUsed,
      },
      { onConflict: 'account_id,user_id,local_date' }
    )
    .select('id')
    .single();
  if (error)
    throw new Error(
      `morning_briefs write failed: ${error.code ?? error.message}`
    );
  return (data as { id: string }).id;
}
