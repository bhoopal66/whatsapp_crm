/**
 * The handlers behind the case Assistant's tools. Each loads the case
 * the way the case routes do (`loadCaseForCaller`: the ACTIVE account,
 * the caller's case role, 404 otherwise) and writes through the same
 * store call the case page's own button uses, as the caller (`actor`),
 * so the Assistant never widens what a person may do:
 *
 *   case_read        the case facts (`facts.ts`), any case role
 *   case_move_stage  POST /api/cases/[id]/stage's path: case writers,
 *                    `from` must still be the stage, never a final stage,
 *                    never on a closed case (`closedAt`, not the stage:
 *                    a legacy approval is closed at the open Approved)
 *   case_add_note    POST /api/cases/[id]/notes's path: case writers
 *   case_task_create case writers, never on a closed case or one with a live
 *                    withdrawal request; a task with its
 *                    own title (431's case_task_create_titled, as the
 *                    caller), owned by the case's agent, else the caller
 *
 * A handler runs only when the router's guard allowed it: the READ
 * directly, a WRITE only after the person's confirmation was consumed.
 * Each re-checks its arguments and that they name the case of the
 * request, and throws a coded refusal (the router audits the error).
 */
import type { ToolHandler } from '@/lib/assist/router';
import { brainSink, stageChangedEvent } from '@/lib/brain/sink';
import { CaseHttpError, loadCaseForCaller } from '@/lib/cases/http';
import {
  caseNotesStore,
  caseSlaStore,
  caseStore,
  caseToolsStore,
} from '@/lib/cases/server';
import { CaseRefusedError } from '@/lib/cases/store';

import { buildCaseFacts, factText, type CaseFacts } from './facts';
import { parseCaseToolArgs, type CaseAssistTool } from './tools';

export type CaseAssistErrorCode =
  'bad_args' | 'not_found' | 'refused' | 'changed' | 'failed';

/** A refusal the panel words; the message is ours, never the database's. */
export class CaseAssistActionError extends Error {
  constructor(readonly code: CaseAssistErrorCode) {
    super(code);
    this.name = 'CaseAssistActionError';
  }
}

export interface CaseHandlerScope {
  accountId: string;
  userId: string;
  /** The case of the request: every call must name it. */
  caseId: string;
  /** Work after the response (Next's `after`); tests pass a stub. */
  defer: (fn: () => Promise<void>) => void;
  now?: () => Date;
}

function argsFor<T extends CaseAssistTool>(
  tool: T,
  raw: unknown,
  scope: CaseHandlerScope
) {
  const args = parseCaseToolArgs(tool, raw);
  if (!args || args.caseId !== scope.caseId)
    throw new CaseAssistActionError('bad_args');
  return args;
}

/** The route's errors as the panel's codes; anything else is 'failed'. */
function coded(err: unknown): CaseAssistActionError {
  if (err instanceof CaseAssistActionError) return err;
  if (err instanceof CaseHttpError)
    return new CaseAssistActionError(
      err.status === 404
        ? 'not_found'
        : err.status === 409
          ? 'changed'
          : 'refused'
    );
  if (err instanceof CaseRefusedError)
    return new CaseAssistActionError('refused');
  return new CaseAssistActionError('failed');
}

/**
 * The case_stage_history row a move just wrote (case_set_stage does not
 * return it): the caller's newest move of the case to that stage. Agent
 * work records it as the proposal's result, for the change checker's
 * evidence. One row read (`lastStageMoveId`), not the case's history.
 * The move has happened, so a failed read is null, never a refusal.
 */
async function movedHistoryId(
  store: ReturnType<typeof caseStore>,
  caseId: string,
  actor: string,
  toStage: string
): Promise<string | null> {
  try {
    return await store.lastStageMoveId(caseId, actor, toStage);
  } catch {
    return null;
  }
}

export function caseAssistHandlers(
  scope: CaseHandlerScope
): Record<CaseAssistTool, ToolHandler> {
  const ctx = { accountId: scope.accountId, userId: scope.userId };
  const now = scope.now ?? (() => new Date());
  return {
    case_read: async (raw): Promise<CaseFacts> => {
      const args = argsFor('case_read', raw, scope);
      try {
        const store = caseStore(scope.accountId);
        const { case: c } = await loadCaseForCaller(ctx, args.caseId, store);
        const [stages, history, timers, checklist] = await Promise.all([
          store.stagesFor(c.accountId, c.bankCode),
          store.history(c.id),
          caseSlaStore().timers(c.id),
          caseToolsStore().checklist(c.id),
        ]);
        return buildCaseFacts({
          case: c,
          stages,
          history: history.stages,
          timers,
          documents: checklist.items,
          now: now(),
        });
      } catch (err) {
        throw coded(err);
      }
    },

    case_move_stage: async (raw) => {
      const args = argsFor('case_move_stage', raw, scope);
      try {
        const store = caseStore(scope.accountId);
        const { case: c } = await loadCaseForCaller(ctx, args.caseId, store, {
          write: true,
        });
        // A closed case never moves here (fail closed): 'closed' is its
        // closedAt, since a legacy approval sits closed at Approved, a stage
        // that is open since 423 and passes the final-stage check.
        if (c.closedAt !== null) throw new CaseAssistActionError('refused');
        // The stage the person saw when they confirmed: moved since, nothing moves.
        // `from` was built from the facts, whose stage went through factText
        // (clipped, no < >), so the raw stage is compared the same way.
        if (factText(c.stage) !== args.from)
          throw new CaseAssistActionError('changed');
        const result = await store.setStage(c.id, scope.userId, args.to, null);
        const moved = stageChangedEvent(
          {
            accountId: scope.accountId,
            caseId: c.id,
            contactId: c.contactId ?? null,
            bankCode: c.bankCode ?? null,
            createdBy: scope.userId,
          },
          result
        );
        if (moved) scope.defer(() => brainSink().record(moved));
        return {
          moved: result.moved,
          stage: args.to,
          historyId: result.moved
            ? await movedHistoryId(store, c.id, scope.userId, result.toStage)
            : null,
        };
      } catch (err) {
        throw coded(err);
      }
    },

    case_add_note: async (raw) => {
      const args = argsFor('case_add_note', raw, scope);
      try {
        const { case: c } = await loadCaseForCaller(
          ctx,
          args.caseId,
          caseStore(scope.accountId),
          { write: true }
        );
        const added = await caseNotesStore().add(c.id, scope.userId, args.body);
        scope.defer(() =>
          brainSink().record({
            kind: 'note',
            ref: {
              accountId: scope.accountId,
              caseId: c.id,
              contactId: c.contactId ?? null,
              bankCode: c.bankCode ?? null,
              createdBy: scope.userId,
            },
            noteId: added.noteId,
            body: args.body,
          })
        );
        return { noteId: added.noteId };
      } catch (err) {
        throw coded(err);
      }
    },

    case_task_create: async (raw) => {
      const args = argsFor('case_task_create', raw, scope);
      try {
        const { case: c } = await loadCaseForCaller(
          ctx,
          args.caseId,
          caseStore(scope.accountId),
          { write: true }
        );
        // A closed case takes no new work (as a stage move: closedAt).
        if (c.closedAt !== null) throw new CaseAssistActionError('refused');
        // A case with a withdrawal request in progress is left alone (the
        // agents skip it at proposal time; the rule holds at approval too).
        const tools = caseToolsStore();
        if (await tools.hasLiveWithdrawal(c.id, scope.accountId))
          throw new CaseAssistActionError('refused');
        const taskId = await tools.createTitledTask({
          caseId: c.id,
          actor: scope.userId,
          title: args.title,
          dueAt: args.dueAt ? new Date(args.dueAt) : null,
        });
        return { taskId };
      } catch (err) {
        throw coded(err);
      }
    },
  };
}
