/**
 * The call Assistant's tool handlers. They run only when the router's
 * guard allowed them: the READ directly, the WRITE only after the
 * person's confirmation was consumed. Each re-checks its arguments name
 * the call of the request and throws a short code on any refusal (the
 * router audits it).
 *
 *   call_read         the call as the caller's RLS shows it (else
 *                     not_found); then, as the transcript route does,
 *                     only when there is text (else no_transcript) a
 *                     'transcript' row in call_access_log on the service
 *                     role, whose guard is the playable rule (else
 *                     refused); then the text, read again after the log
 *   call_create_task  a follow_up task, the caller's own, on the call's
 *                     customer, inserted on the caller's client as
 *                     POST /api/tasks does (RLS decides)
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { ToolHandler } from '@/lib/assist/router';
import { logRecordingAccess, visibleCall } from '@/lib/pbx/calls';
import {
  readTranscriptState,
  readTranscriptText,
  transcriptHasBody,
} from '@/lib/pbx/transcript-state';
import { parseCreateTaskBody } from '@/lib/tasks/requests';

import type { CallFacts } from './prompt';
import { parseCallToolArgs, type CallAssistTool } from './tools';

export class CallAssistActionError extends Error {
  constructor(code: string) {
    super(code);
    this.name = 'CallAssistActionError';
  }
}

export interface CallRead {
  facts: CallFacts;
  transcript: string;
}

function argsFor<T extends CallAssistTool>(
  tool: T,
  raw: unknown,
  callId: string
) {
  const args = parseCallToolArgs(tool, raw);
  if (!args || args.callId !== callId)
    throw new CallAssistActionError('bad_args');
  return args;
}

function dubaiDay(iso: string | null): string | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + 4 * 3_600_000).toISOString().slice(0, 10);
}

export function callAssistHandlers(deps: {
  /** The caller's own client (RLS). */
  rls: SupabaseClient;
  /** The service role: the access log and the transcript. */
  service: SupabaseClient;
  accountId: string;
  userId: string;
  callId: string;
}): Record<CallAssistTool, ToolHandler> {
  const { rls, service, accountId, userId, callId } = deps;
  return {
    call_read: async (raw) => {
      argsFor('call_read', raw, callId);
      const call = await visibleCall(rls, callId);
      if (!call || call.account_id !== accountId)
        throw new CallAssistActionError('not_found');
      // Before the log row only the state is read, never the text.
      // Nothing to read (working, failed or none) logs no read.
      const state = await readTranscriptState(service, accountId, callId);
      if (
        state?.status !== 'done' ||
        !(await transcriptHasBody(service, accountId, callId))
      )
        throw new CallAssistActionError('no_transcript');
      const refused = await logRecordingAccess(
        service,
        call,
        userId,
        'transcript'
      );
      if (refused) throw new CallAssistActionError('refused');
      // Read again after the log: an erasure since takes the text.
      const [text, { data: c }] = await Promise.all([
        readTranscriptText(service, accountId, callId),
        rls
          .from('calls')
          .select('direction, started_at, talk_seconds')
          .eq('id', callId)
          .maybeSingle(),
      ]);
      if (!text) throw new CallAssistActionError('no_transcript');
      const transcript = text.body;
      const meta = c as {
        direction: string;
        started_at: string | null;
        talk_seconds: number | null;
      } | null;
      const result: CallRead = {
        facts: {
          direction: meta?.direction ?? 'inbound',
          day: dubaiDay(meta?.started_at ?? call.started_at),
          talkSeconds: meta?.talk_seconds ?? null,
        },
        transcript,
      };
      return result;
    },

    call_create_task: async (raw) => {
      const args = argsFor('call_create_task', raw, callId);
      const call = await visibleCall(rls, callId);
      if (!call || call.account_id !== accountId)
        throw new CallAssistActionError('not_found');
      const parsed = parseCreateTaskBody(
        {
          title: args.title,
          kind: 'follow_up',
          source: 'manual',
          contactId: call.contact_id,
          dueAt: args.dueAt,
        },
        userId
      );
      if (!parsed.ok) throw new CallAssistActionError('bad_args');
      const { data, error } = await rls
        .from('tasks')
        .insert({
          ...parsed.values,
          account_id: accountId,
          created_by: userId,
        })
        .select('id')
        .single();
      if (error || !data)
        throw new CallAssistActionError(
          error?.code === '42501' ? 'refused' : 'failed'
        );
      return { taskId: (data as { id: string }).id };
    },
  };
}
