// ============================================================
// Public API shapes for pipelines, deals and tasks (scopes deals:read,
// tasks:read, tasks:write). Pure projections plus one people lookup;
// the routes scope every read by the key's account (service role).
//
// People are carried as auth user ids, like a conversation's
// `assigned_agent_id`, with the display name next to them. A deal's
// owner is its assignee, else its creator (`deal_owner()` in 080):
// `deals.assigned_to` is a profiles.id, `deals.user_id` an auth id.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

export const DEAL_STATUSES = ['open', 'won', 'lost'] as const;
export type DealStatus = (typeof DEAL_STATUSES)[number];

export const DEAL_COLUMNS =
  'id, title, value, currency, status, expected_close_date, notes, pipeline_id, stage_id, contact_id, conversation_id, assigned_to, user_id, created_at, updated_at, stage_entered_at, closed_at, next_step, next_step_due, lost_reason, lost_note, forecast_category';

export const TASK_COLUMNS =
  'id, kind, title, note, status, due_at, contact_id, conversation_id, deal_id, assigned_to, source, created_by, created_at, updated_at, completed_at';

/**
 * A task on a personal chat is as private as the chat (its title and
 * note carry the chat's subject): the API reads tasks with this select
 * and the filters of `PERSONAL_CHAT_TASK_FILTERS`. The embed comes back
 * null for a personal chat, and the `or` keeps a task only when it has
 * no chat or its chat survived. Filtered in the query, so a page stays
 * full and the cursor stays right. serializeTask never shows the embed.
 */
export const TASK_READ_SELECT = `${TASK_COLUMNS}, conversation:conversations!left(personal_owner_id)`;
export const PERSONAL_CHAT_TASK_FILTERS = {
  embedIsNull: 'conversation.personal_owner_id',
  keep: 'conversation_id.is.null,conversation.not.is.null',
} as const;

export interface ApiPerson {
  user_id: string;
  name: string | null;
}

export interface ApiStage {
  id: string;
  name: string;
  position: number;
  /** How likely a deal here is to be won, 0-100 (473); null: not set. */
  win_probability: number | null;
}

export interface ApiPipeline {
  id: string;
  name: string;
  stages: ApiStage[];
  created_at: string;
}

export interface ApiDeal {
  id: string;
  title: string;
  value: number | null;
  currency: string | null;
  status: string;
  expected_close_date: string | null;
  notes: string | null;
  pipeline_id: string;
  stage: { id: string; name: string; win_probability: number | null } | null;
  contact_id: string | null;
  conversation_id: string | null;
  /** The assignee, else the creator. */
  owner: ApiPerson | null;
  created_at: string;
  updated_at: string;
  /** When the deal arrived at its stage (migration 416); null for a
   *  deal that has not moved since before then. */
  stage_entered_at: string | null;
  /** When it was marked won or lost; null while open, and for a deal
   *  closed before migration 416. */
  closed_at: string | null;
  /** What happens next, and by when (migration 461). */
  next_step: string | null;
  next_step_due: string | null;
  /** Why a lost deal was lost, and a few words more (461). */
  lost_reason: string | null;
  lost_note: string | null;
  /** The rep's forecast call (473): pipeline, best_case, commit,
   *  omitted; null when not set. */
  forecast_category: string | null;
}

export interface ApiTask {
  id: string;
  kind: string;
  title: string;
  note: string | null;
  status: string;
  due_at: string | null;
  contact_id: string | null;
  conversation_id: string | null;
  deal_id: string | null;
  assignee: ApiPerson | null;
  /** 'api' for a task this API created; others come from the app. */
  source: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

type Row = Record<string, unknown>;
const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

/** profiles.id → auth user id, and auth user id → name, in one account. */
export interface People {
  userOfProfile: Map<string, string>;
  nameOfUser: Map<string, string | null>;
}

export const NO_PEOPLE: People = {
  userOfProfile: new Map(),
  nameOfUser: new Map(),
};

/**
 * The people the given rows name, read once. Profile ids resolve to
 * auth ids (a deal's assignee); auth ids get their names. Only this
 * account's profiles are read, so a stray id resolves to nothing.
 */
export async function loadPeople(
  db: SupabaseClient,
  accountId: string,
  ids: { profileIds?: readonly string[]; userIds?: readonly string[] }
): Promise<People> {
  const profileIds = [...new Set(ids.profileIds ?? [])];
  const userIds = [...new Set(ids.userIds ?? [])];
  if (profileIds.length === 0 && userIds.length === 0) return NO_PEOPLE;
  const ors = [
    profileIds.length ? `id.in.(${profileIds.join(',')})` : null,
    userIds.length ? `user_id.in.(${userIds.join(',')})` : null,
  ].filter(Boolean);
  const { data, error } = await db
    .from('profiles')
    .select('id, user_id, full_name')
    .eq('account_id', accountId)
    .or(ors.join(','));
  if (error) throw error;
  const people: People = { userOfProfile: new Map(), nameOfUser: new Map() };
  for (const p of (data ?? []) as Row[]) {
    const id = str(p.id);
    const user = str(p.user_id);
    if (!id || !user) continue;
    people.userOfProfile.set(id, user);
    people.nameOfUser.set(user, str(p.full_name));
  }
  return people;
}

const person = (userId: string | null, people: People): ApiPerson | null =>
  userId
    ? { user_id: userId, name: people.nameOfUser.get(userId) ?? null }
    : null;

/** A pipeline and its stages, in board order. */
export function serializePipeline(p: Row, stages: readonly Row[]): ApiPipeline {
  return {
    id: p.id as string,
    name: p.name as string,
    stages: stages
      .filter((s) => s.pipeline_id === p.id)
      .map((s) => ({
        id: s.id as string,
        name: s.name as string,
        position: Number(s.position) || 0,
        win_probability: probability(s.win_probability),
      }))
      .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)),
    created_at: p.created_at as string,
  };
}

/** The auth id of a deal's owner: the assignee, else the creator. */
export function dealOwnerUserId(d: Row, people: People): string | null {
  const assignee = str(d.assigned_to);
  if (assignee) return people.userOfProfile.get(assignee) ?? null;
  return str(d.user_id);
}

export function serializeDeal(
  d: Row,
  stageNames: ReadonlyMap<string, string>,
  people: People,
  stageProbabilities: ReadonlyMap<string, number | null> = new Map()
): ApiDeal {
  const stageId = str(d.stage_id);
  const value =
    d.value === null || d.value === undefined ? null : Number(d.value);
  return {
    id: d.id as string,
    title: d.title as string,
    value: value !== null && Number.isFinite(value) ? value : null,
    currency: str(d.currency),
    status: d.status as string,
    expected_close_date: str(d.expected_close_date),
    notes: str(d.notes),
    pipeline_id: d.pipeline_id as string,
    stage: stageId
      ? {
          id: stageId,
          name: stageNames.get(stageId) ?? '',
          win_probability: stageProbabilities.get(stageId) ?? null,
        }
      : null,
    contact_id: str(d.contact_id),
    conversation_id: str(d.conversation_id),
    owner: person(dealOwnerUserId(d, people), people),
    created_at: d.created_at as string,
    updated_at: d.updated_at as string,
    stage_entered_at: str(d.stage_entered_at),
    closed_at: str(d.closed_at),
    next_step: str(d.next_step),
    next_step_due: str(d.next_step_due),
    lost_reason: str(d.lost_reason),
    lost_note: str(d.lost_note),
    forecast_category: str(d.forecast_category),
  };
}

export function serializeTask(t: Row, people: People): ApiTask {
  return {
    id: t.id as string,
    kind: t.kind as string,
    title: t.title as string,
    note: str(t.note),
    status: t.status as string,
    due_at: str(t.due_at),
    contact_id: str(t.contact_id),
    conversation_id: str(t.conversation_id),
    deal_id: str(t.deal_id),
    assignee: person(str(t.assigned_to), people),
    source: t.source as string,
    created_at: t.created_at as string,
    updated_at: t.updated_at as string,
    completed_at: str(t.completed_at),
  };
}

/** A stage's win probability as the API shows it: 0-100, or null. */
const probability = (v: unknown): number | null => {
  const n = v === null || v === undefined ? NaN : Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
};

/** The names and win probabilities (473) of the stages the deals name
 *  (this account's only). */
export async function loadStages(
  db: SupabaseClient,
  accountId: string,
  stageIds: readonly string[]
): Promise<{
  names: Map<string, string>;
  probabilities: Map<string, number | null>;
}> {
  const ids = [...new Set(stageIds)];
  const out = {
    names: new Map<string, string>(),
    probabilities: new Map<string, number | null>(),
  };
  if (ids.length === 0) return out;
  const { data, error } = await db
    .from('pipeline_stages')
    .select('id, name, win_probability, pipelines!inner(account_id)')
    .in('id', ids)
    .eq('pipelines.account_id', accountId);
  if (error) throw error;
  for (const s of (data ?? []) as Row[]) {
    out.names.set(s.id as string, s.name as string);
    out.probabilities.set(s.id as string, probability(s.win_probability));
  }
  return out;
}

/** Stage id → name for the stages the deals name (this account's only). */
export async function loadStageNames(
  db: SupabaseClient,
  accountId: string,
  stageIds: readonly string[]
): Promise<Map<string, string>> {
  return (await loadStages(db, accountId, stageIds)).names;
}

/** One deal of this workspace, as stored and as the API shows it. */
export async function readApiDeal(
  db: SupabaseClient,
  accountId: string,
  id: string
): Promise<{ row: Record<string, unknown>; deal: ApiDeal } | null> {
  const { data, error } = await db
    .from('deals')
    .select(DEAL_COLUMNS)
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const row = data as Record<string, unknown>;
  const [stages, people] = await Promise.all([
    loadStages(db, accountId, row.stage_id ? [row.stage_id as string] : []),
    loadPeople(db, accountId, {
      profileIds: row.assigned_to ? [row.assigned_to as string] : [],
      userIds: row.user_id ? [row.user_id as string] : [],
    }),
  ]);
  return {
    row,
    deal: serializeDeal(row, stages.names, people, stages.probabilities),
  };
}
