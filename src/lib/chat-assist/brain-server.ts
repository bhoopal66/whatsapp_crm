/**
 * Server wiring of `ChatAssistBrainPort` (`brain.ts`): the same pieces
 * the /api/brain routes use, with the account and the actor from the
 * session. Brain text (a query, a remembered note) is never logged.
 */
import type { AccountContext } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { ingestRemember } from '@/lib/brain/ingest';
import { searchBrain } from '@/lib/brain/search';
import {
  brainDeps,
  brainEnabled,
  brainPages,
  brainStore,
} from '@/lib/brain/server';
import { markPagesDirty } from '@/lib/brain/sink';
import { BrainError } from '@/lib/brain/store';
import { CaseHttpError, loadCaseForCaller } from '@/lib/cases/http';
import { caseStore } from '@/lib/cases/server';
import { RateLimiter, RpcRateStore } from '@/lib/edge';
import { assertAiTransfer } from '@/lib/privacy/ai-transfer';
import { supabaseAdmin } from '@/lib/submission-groups/server';

import type { CaseStore } from '@/lib/cases/store';

import type { ChatAssistBrainPort, ChatAssistRememberResult } from './brain';

/** At most this many hits go to the model (the route allows 20). */
export const CHAT_ASSIST_BRAIN_HITS = 6;

/** What `remember` stores and marks through; tests pass fakes. */
export interface ChatAssistBrainServerDeps {
  ingest: typeof ingestRemember;
  markDirty: (accountId: string, itemIds: string[]) => Promise<void>;
  markReplaced: (
    actorId: string,
    accountId: string,
    oldId: string,
    newId: string
  ) => Promise<boolean>;
  cases: () => Pick<CaseStore, 'get' | 'role'>;
}

const serverDeps = (accountId: string): ChatAssistBrainServerDeps => ({
  ingest: ingestRemember,
  markDirty: (account, ids) => markPagesDirty(brainPages(), account, ids),
  markReplaced: (actor, account, oldId, newId) =>
    brainStore().markReplaced(actor, account, oldId, newId),
  cases: () => caseStore(accountId),
});

export function chatAssistBrainPort(
  ctx: Pick<
    AccountContext,
    'accountId' | 'userId' | 'role' | 'salesRestricted'
  >,
  /** The workspace's AI config: the provider the brain text would go to. */
  ai: { provider: string; model: string | null } | null,
  deps: ChatAssistBrainServerDeps = serverDeps(ctx.accountId)
): ChatAssistBrainPort {
  const { accountId, userId } = ctx;
  return {
    access: !ctx.salesRestricted && hasMinRole(ctx.role, 'agent'),
    enabled: () => brainEnabled(accountId),
    transfer: async (purpose, bytes) => {
      if (!ai) throw new Error('no AI config');
      await assertAiTransfer(
        { accountId, provider: ai.provider },
        purpose,
        ai.model,
        bytes
      );
    },
    searchAllowed: async () =>
      (
        await new RateLimiter(new RpcRateStore(supabaseAdmin())).check(
          'brain.search',
          `${accountId}:${userId}`
        )
      ).allowed,
    search: (query, filters) =>
      searchBrain(brainDeps(), {
        actorId: userId,
        accountId,
        query,
        ...(filters?.contactId
          ? { filters: { contactId: filters.contactId } }
          : {}),
        limit: CHAT_ASSIST_BRAIN_HITS,
      }),
    remember: async (text, contactId, replaces) => {
      // The Replace… flow (the /brain remember route): the note goes in
      // the old item's case, which the caller must be able to read; 194
      // derives the contact from the case, so none is passed with one.
      const caseId = replaces?.caseId ?? null;
      if (caseId) {
        try {
          await loadCaseForCaller(ctx, caseId, deps.cases());
        } catch (err) {
          if (err instanceof CaseHttpError && err.status === 404)
            return { ok: false, reason: 'not_found' };
          throw err;
        }
      }
      const r = await deps.ingest(brainDeps(), userId, text, {
        accountId,
        caseId,
        contactId: caseId ? null : contactId,
        // The model proposed it; the person confirmed it.
        aiGenerated: true,
      });
      if (!r.ok) return { ok: false, reason: 'redaction' };
      await deps.markDirty(accountId, r.itemIds);
      if (!replaces)
        return {
          ok: true,
          itemIds: r.itemIds,
          replaced: false,
          replaceError: null,
        };
      // Remember items de-duplicate on (actor, text) whatever the case:
      // an already stored chunk may be another case's older note, so the
      // old item is marked only when every chunk is new (as the route).
      if (r.existing > 0)
        return {
          ok: true,
          itemIds: r.itemIds,
          replaced: false,
          replaceError: 'DUPLICATE_NOTE',
        };
      return {
        ok: true,
        itemIds: r.itemIds,
        ...(await markReplacedBy(
          deps,
          userId,
          accountId,
          replaces.itemId,
          r.itemIds[0] ?? null
        )),
      };
    },
  };
}

/**
 * The note is already stored, so a failed mark never fails the call: a
 * refusal is its hint, anything else logged (RPC name and code only).
 */
async function markReplacedBy(
  deps: ChatAssistBrainServerDeps,
  userId: string,
  accountId: string,
  oldId: string,
  newId: string | null
): Promise<
  Pick<
    Extract<ChatAssistRememberResult, { ok: true }>,
    'replaced' | 'replaceError'
  >
> {
  if (newId === null) return { replaced: false, replaceError: null };
  try {
    const replaced = await deps.markReplaced(userId, accountId, oldId, newId);
    return { replaced, replaceError: null };
  } catch (err) {
    if (err instanceof BrainError && err.reason !== null)
      return { replaced: false, replaceError: err.reason };
    console.error(
      '[chat-assist] remember replace failure:',
      err instanceof BrainError ? `${err.fn} ${err.code}` : 'unexpected'
    );
    return { replaced: false, replaceError: null };
  }
}
