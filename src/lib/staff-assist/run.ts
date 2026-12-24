/**
 * One staff assistant request: the person's question, answered by the
 * model with its tools, through 019e's agent loop and 019a's guarded
 * router (rate limits, loop guard, audit; every call supervised). The
 * result carries the answer, why the run stopped and which tools ran
 * with what outcome, never their arguments or results; and the notes it
 * prepared (`cards`), each held for the person's own Save. Nothing is
 * written in a run (`hold-notes.ts`).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { AgentModelError, runAgent } from '@/lib/assist/middleware';
import type { AgentMessage } from '@/lib/assist/middleware';
import {
  auditAfterAgent,
  supabaseAgentRunAuditSink,
} from '@/lib/assist/middleware.builtin';
import type { AiConfig } from '@/lib/ai/types';

import { holdNotes } from './hold-notes';
import {
  staffAssistModel,
  type StaffAssistModelState,
  STAFF_ASSIST_BUDGET_MS,
} from './model';
import type { EarlierNote, NoteCard } from './note-card';
import { buildStaffAssistPrompt } from './prompt';
import { earlierNotesResult } from './protocol';
import {
  createStaffAssistRouter,
  STAFF_ASSIST_MODE,
  staffAssistContext,
} from './router';
import { staffAssistHandlers } from './tools';

export const STAFF_ASSIST_MAX_ROUNDS = 6;
export const STAFF_ASSIST_CHANNEL = 'staff-assist';

export type StaffAssistStop = 'answer' | 'step_cap' | 'limit';
export interface StaffAssistCall {
  tool: string;
  /** `held`: nothing ran, a note waits for the person. */
  status: 'ok' | 'error' | 'denied' | 'held';
}
export interface StaffAssistTurn {
  role: 'user' | 'assistant';
  text: string;
  /** On an answer: what became of the notes it prepared. */
  notes?: EarlierNote[];
}
export interface StaffAssistResult {
  answer: string;
  stoppedBy: StaffAssistStop;
  calls: StaffAssistCall[];
  /** The notes it prepared, for the person to save, change or drop. */
  cards: NoteCard[];
}

function callStatus(content: string): StaffAssistCall['status'] {
  try {
    const s = (JSON.parse(content) as { status?: unknown }).status;
    if (s === 'ok' || s === 'error') return s;
    if (s === 'needs_confirmation') return 'held';
  } catch {
    // Not the router's JSON: reported as refused.
  }
  return 'denied';
}

export async function runStaffAssist(args: {
  config: AiConfig;
  userId: string;
  accountId: string;
  rls: SupabaseClient;
  admin: SupabaseClient;
  message: string;
  history: StaffAssistTurn[];
  locale?: string;
}): Promise<StaffAssistResult> {
  const { userId, accountId, admin } = args;
  const ctx = staffAssistContext({ userId, accountId });
  const deps = { userId, accountId, rls: args.rls, admin };
  // No confirmed note here, so no handler of this run can write one.
  const assist = createStaffAssistRouter(admin, staffAssistHandlers(deps));
  const said = (role: StaffAssistTurn['role']) =>
    args.history
      .filter((t) => t.role === role)
      .flatMap((t) => [
        t.text,
        ...(t.notes ?? []).flatMap((n) => [n.customer ?? '', n.note]),
      ]);
  const notes = holdNotes(assist, deps, {
    own: [...said('user'), args.message],
    assistant: said('assistant'),
  });
  const messages: AgentMessage[] = [
    ...args.history.flatMap((t): AgentMessage[] => [
      { role: t.role, content: t.text },
      ...(t.notes?.length ? [earlierNotesResult(t.notes)] : []),
    ]),
    { role: 'user', content: args.message },
  ];
  const state: StaffAssistModelState = { stop: null };
  const model = staffAssistModel({
    config: args.config,
    accountId,
    admin,
    systemPrompt: buildStaffAssistPrompt(args.locale),
    maxRounds: STAFF_ASSIST_MAX_ROUNDS,
    priorAssistantTurns: args.history.filter((t) => t.role === 'assistant')
      .length,
    deadlineAt: Date.now() + STAFF_ASSIST_BUDGET_MS,
    state,
  });

  let result;
  try {
    result = await runAgent(
      { model, router: notes.router, maxRounds: STAFF_ASSIST_MAX_ROUNDS },
      [auditAfterAgent(supabaseAgentRunAuditSink(admin))],
      {
        runId: ctx.runId,
        userId,
        workspaceId: accountId,
        channel: STAFF_ASSIST_CHANNEL,
        mode: STAFF_ASSIST_MODE,
        messages,
      }
    );
  } catch (err) {
    // The answer is lost, and with it the cards of notes already held.
    await notes.release();
    // The provider's AiError (spend cap, transfer refused, …) unchanged.
    if (err instanceof AgentModelError && err.cause !== undefined)
      throw err.cause;
    throw err;
  }

  const calls = result.messages
    .slice(messages.length)
    .filter((m) => m.role === 'tool')
    .map((m) => ({ tool: m.name ?? '', status: callStatus(m.content) }));
  return {
    answer: result.text,
    stoppedBy: state.stop ?? 'answer',
    calls,
    cards: notes.cards,
  };
}
