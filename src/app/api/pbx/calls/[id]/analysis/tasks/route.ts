// ============================================================
// POST /api/pbx/calls/{callId}/analysis/tasks — one of OUR next steps
// in a call's saved analysis (migration 402) made into a follow-up
// task, by the person's click. docs/call-transcripts.md, "Call
// analysis".
//
// Body: { step: number, action: string }  (the step's place in the
//   report and the words the person saw)
//   201 { task: { id, title, assigned_to }, existing: false }
//   200 { task, existing: true, state: 'open' | 'done' | 'cancelled' }
//       the task of this step of this call is already there, open or
//       not: a step that was done is not filed again
//   403 { code: 'customer_not_visible' }  the caller sees the call but
//       not its customer (tasks_insert asks can_view_contact)
//
// No model is asked and nothing reaches the customer: the task is the
// person's own write, on their own client (RLS decides, as
// POST /api/tasks does). The step's words come from the saved report,
// which is the transcript in other words, so it is opened as the
// analysis route opens it:
//  1. the call is read on the caller's client: one they cannot see is
//     404 and nothing below runs;
//  2. an agent and up (a task needs one), else 403;
//  3. the saved report is read only after a 'transcript' row is
//     written to call_access_log (a recording that is not playable is
//     refused, 409).
// The step must be ours ("us"), and still the one the person saw
// (409 `changed` after an "Analyse again"). The task is on the call's
// customer, for the team member on the call when the caller may see
// them (449), else for the caller; due date left open, the step's
// "when" goes in the note.
// ============================================================

import { NextResponse } from 'next/server';
import { getLocale, getTranslations } from 'next-intl/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { visiblePeople } from '@/lib/auth/people-visibility';
import {
  nextStepAssignee,
  nextStepNote,
  nextStepSourceRef,
  parseNextStepRequest,
  pickNextStep,
} from '@/lib/call-analysis/next-step-task';
import { readStoredInsights } from '@/lib/call-analysis/report';
import { hasCallAnalysis, readCallAnalysis } from '@/lib/call-analysis/store';
import { pbxServiceDb } from '@/lib/pbx/admin';
import { UUID, fail, logRecordingAccess, visibleCall } from '@/lib/pbx/calls';
import { parseCreateTaskBody, taskDbErrorResponse } from '@/lib/tasks/requests';

const NO_STORE = { 'Cache-Control': 'no-store' };
const TASK_COLUMNS = 'id, title, assigned_to, status';
const STEP_REFUSALS = {
  no_step: 'That next step is no longer in the analysis.',
  changed: 'The analysis has changed since it was shown. Reopen it.',
  not_ours: 'Only our own next steps can become tasks.',
} as const;

type TaskRow = {
  id: string;
  title: string;
  assigned_to: string | null;
  status: string;
};

/** The call's day, Dubai time, as YYYY-MM-DD; null when unknown. */
function dubaiDay(iso: string | null): string | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + 4 * 3_600_000).toISOString().slice(0, 10);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await context.params;
    if (!UUID.test(id)) return fail('Call not found', 404);
    const body = parseNextStepRequest(await request.json().catch(() => null));
    if (!body) return fail('Invalid request body', 400);

    const call = await visibleCall(supabase, id);
    if (!call || call.account_id !== accountId)
      return fail('Call not found', 404);

    const service = pbxServiceDb();
    // Nothing saved logs no read.
    if (!(await hasCallAnalysis(service, call)))
      return NextResponse.json(
        { error: STEP_REFUSALS.no_step, code: 'no_step' },
        { status: 409 }
      );
    const refused = await logRecordingAccess(
      service,
      call,
      userId,
      'transcript'
    );
    if (refused) return refused;
    // Read after the log: an erasure since takes the report.
    const row = await readCallAnalysis(service, call);
    const insights = row && readStoredInsights(row.insights);
    if (!insights)
      return NextResponse.json(
        { error: STEP_REFUSALS.no_step, code: 'no_step' },
        { status: 409 }
      );
    const picked = pickNextStep(insights, body.step, body.action);
    if (!picked.ok)
      return NextResponse.json(
        { error: STEP_REFUSALS[picked.code], code: picked.code },
        { status: 409 }
      );

    const assignee = nextStepAssignee({
      callUserId: call.user_id ?? null,
      callerId: userId,
      visible:
        call.user_id && call.user_id !== userId
          ? await visiblePeople(supabase)
          : new Set<string>(),
    });

    // One task per step of one call: its source_ref names both, and
    // 085's UNIQUE (account_id, source, source_ref) holds it even for
    // two clicks at the same moment.
    const sourceRef = nextStepSourceRef(call.id, picked.title);
    const findTask = () =>
      supabase
        .from('tasks')
        .select(TASK_COLUMNS)
        .eq('account_id', accountId)
        .eq('source', 'manual')
        .eq('source_ref', sourceRef)
        .limit(1)
        .maybeSingle();
    const alreadyThere = (row: TaskRow | null) => {
      const { status, ...task } = row ?? { status: 'open' };
      return NextResponse.json(
        {
          task: row ? task : null,
          existing: true,
          state: status,
        },
        { headers: NO_STORE }
      );
    };
    const found = await findTask();
    if (found.error) {
      console.error('[call-analysis] next-step task lookup failed');
      return fail('Failed to create task', 500);
    }
    if (found.data) return alreadyThere(found.data as TaskRow);

    const locale = await getLocale();
    const t = await getTranslations({
      locale,
      namespace: 'CustomerTimeline.callAnalysis',
    });
    const day = dubaiDay(call.started_at);
    const note = nextStepNote({
      from: day ? t('taskFrom', { day }) : t('taskFromUndated'),
      when: picked.when ? t('taskWhen', { when: picked.when }) : null,
    });

    const insert = async (holder: string) => {
      const parsed = parseCreateTaskBody(
        {
          title: picked.title,
          note,
          kind: 'follow_up',
          source: 'manual',
          contactId: call.contact_id,
          assignedTo: holder,
        },
        userId
      );
      if (!parsed.ok)
        return { data: null, error: { code: 'bad_args', hint: null } };
      return supabase
        .from('tasks')
        .insert({
          ...parsed.values,
          account_id: accountId,
          created_by: userId,
          source_ref: sourceRef,
        })
        .select('id, title, assigned_to')
        .single();
    };

    let created = await insert(assignee);
    // The team member on the call can no longer hold a task (left, or
    // deactivated: tasks_guard's 23514): the caller keeps it instead.
    if (created.error?.code === '23514' && assignee !== userId)
      created = await insert(userId);
    if (created.error?.code === '23505') {
      // Someone filed this step a moment ago: theirs stands.
      const again = await findTask();
      return alreadyThere((again.data as TaskRow | null) ?? null);
    }
    // 332 refuses the reference itself until 463 is applied: that says
    // nothing about the customer.
    const noReference = created.error?.hint === 'SYSTEM_REFERENCE';
    if (noReference)
      console.error('[call-analysis] next-step task refused: apply 463');
    if (created.error?.code === '42501' && !noReference && call.contact_id)
      return NextResponse.json(
        {
          error: "You can't see this customer",
          code: 'customer_not_visible',
        },
        { status: 403 }
      );
    if (created.error || !created.data) {
      if (created.error?.code === 'bad_args')
        return fail('That next step cannot be a task', 400);
      return taskDbErrorResponse(
        created.error ?? { code: 'unknown' },
        'Failed to create task'
      );
    }
    return NextResponse.json(
      { task: created.data, existing: false },
      { status: 201, headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
