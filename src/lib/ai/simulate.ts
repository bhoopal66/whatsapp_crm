import type { SupabaseClient } from '@supabase/supabase-js';
import { generateReply } from './generate';
import { buildSystemPrompt } from './defaults';
import { latestUserMessage } from './query';
import { matchEscalationKeyword } from './escalation';
import { optOutWordOf } from './opt-out-word';
import {
  autoReplyPromptNotes,
  generateOnRoute,
  keywordHandoffMessage,
  knowledgeGateFailure,
  openQuestionOf,
  raiseSmallRoute,
  retrieveForReply,
  routeTurns,
  sensitiveDataReplyFor,
  type RetrievalGateFailure,
} from './auto-reply';
import { routeMessage, type RouterSource, type RouterTier } from './router';
import { enforcedPartnerBanks } from './typesafe-gates';
import type { KnowledgeRetrieval } from './knowledge';
import {
  AiError,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
} from './types';

export interface SimulateArgs {
  /** Client the knowledge base is read through (the caller's own). */
  db: SupabaseClient;
  accountId: string;
  config: AiConfig;
  /** The running transcript, oldest first, already bounded by the caller. */
  messages: ChatMessage[];
  /** What the model call is for, in the AI transfer register. */
  purpose: string;
  /** Extra per-reply instructions for the system prompt. */
  notes?: string[];
  /** The campaign a real chat is replying to (`loadCampaignContext`),
   *  as live passes it to the prompt. A test chat has none. */
  campaign?: { name: string; body: string | null } | null;
}

/**
 * Which tier answered, when the account routes between models (077).
 * Absent with routing off: one model, no tier choice, no escalation.
 */
export interface SimulatedRouting {
  tier: RouterTier;
  /** The model whose answer this is (the last generation's). */
  model: string;
  source: RouterSource;
  /** The one extra generation on the account's model ran. */
  escalated: boolean;
  /** Every generation, in order, under its own model, a failed one that
   *  was retried included (its billed spend, if any): the caller logs
   *  each, as auto-reply does. */
  generations: { model: string; usage: AiUsage | null }[];
}

export type SimulatedReply =
  | {
      kind: 'gate';
      reply: string;
      handoff: true;
      handoffReason: 'keyword' | 'no_knowledge' | 'error';
      detail: string;
      /** Set when the gate came after a routed generation. */
      routing?: SimulatedRouting;
    }
  | {
      /** The sensitive-data warning (081): sent instead of any answer. */
      kind: 'sensitive';
      reply: string;
      handoff: false;
      handoffReason: null;
    }
  | {
      kind: 'model';
      reply: string;
      handoff: boolean;
      /** `keyword`: the turn was an opt-out word (`opt-out-word.ts`),
       *  handed over whatever the model wrote. */
      handoffReason: 'model' | 'keyword' | null;
      usage: AiUsage | null;
      excerpts: number;
      routing?: SimulatedRouting;
    };

/**
 * The auto-reply bot's answer to a transcript, without WhatsApp. It makes
 * the live bot's decisions (`auto-reply.ts`), through the same helpers, in
 * the same order: the sensitive-data warning, the escalation-keyword
 * gate, the model-tier router, knowledge retrieval and its gate (a failed
 * search with a floor or strict grounding hands off as `error`), the
 * `auto_reply` system prompt with the account's prompt lines, and the
 * routed model with live's one escalation onto the account's model. A
 * gate hand-over, and a model hand-over without a closing line, comes
 * back as the configured handoff message (or empty). An opt-out word
 * (STOP, unsubscribe) is answered by the model's one closing line with
 * nothing retrieved, and is a hand-over whatever the model wrote; a gate
 * that stops such a turn first says nothing. As live, which also stamps
 * the contact (a test has none). Nothing
 * is logged here; usage logging and error mapping belong to the caller,
 * and errors from the model call propagate.
 *
 * Not simulated: the TypeSafe decision layer (migration 063: triage, the
 * passage filter, the guardrail), approved-answers mode (081), and the
 * operational gates (reply cap, rate limit, time budget). The router's
 * own Jev judgment is used, as live does: it is not a 063 safety check.
 */
export async function simulateBotReply(
  args: SimulateArgs
): Promise<SimulatedReply> {
  const { db, accountId, config, messages, purpose, notes, campaign } = args;
  // A test has no burst: the newest customer message is the turn.
  const question = latestUserMessage(messages);
  // An opt-out word (`opt-out-word.ts`): a hand-over at whichever gate
  // the turn stops, with nothing said but the model's own closing line,
  // as live.
  const optOutWord = optOutWordOf(question);

  const sensitive = sensitiveDataReplyFor(config, question);
  if (sensitive) {
    if (optOutWord) {
      // No warning to someone who asked us to stop, and no model.
      return {
        kind: 'gate',
        reply: '',
        handoff: true,
        handoffReason: 'keyword',
        detail: optOutWord,
      };
    }
    return {
      kind: 'sensitive',
      reply: sensitive,
      handoff: false,
      handoffReason: null,
    };
  }

  // Gate 1: escalation keywords.
  const keyword = matchEscalationKeyword(question, config.escalationKeywords);
  if (keyword) {
    return {
      kind: 'gate',
      // Not to someone who asked us to stop writing.
      reply: optOutWord ? '' : (keywordHandoffMessage(config) ?? ''),
      handoff: true,
      handoffReason: 'keyword',
      detail: keyword,
    };
  }

  // The tier for this message. TypeSafe triage is not simulated, so no
  // turn is raised for being urgent or ready to apply.
  const { openText, openQuestion, greetingsOnly } = openQuestionOf(
    messages,
    null,
    question
  );
  const route = raiseSmallRoute(
    await routeMessage({
      config,
      accountId,
      message: openQuestion,
      recentTurns: routeTurns(messages, openText),
      journeyStage: 'open_conversation',
      ctx: { inFlow: false },
    }),
    config,
    { urgent: false, readyToApply: false, greetingsOnly }
  );
  const routed = route.source !== 'fixed';
  const generations: SimulatedRouting['generations'] = [];
  let escalated = false;
  const routingInfo = (): SimulatedRouting | undefined =>
    routed
      ? {
          tier: route.tier,
          model: generations.at(-1)?.model ?? route.model,
          source: route.source,
          escalated,
          generations: [...generations],
        }
      : undefined;
  const gateOut = (gap: RetrievalGateFailure): SimulatedReply => ({
    kind: 'gate',
    reply: config.handoffMessage ?? '',
    handoff: true,
    handoffReason: gap.errored ? 'error' : 'no_knowledge',
    detail: gap.detail,
    ...(generations.length ? { routing: routingInfo() } : {}),
  });

  // Gate 2: retrieval, unless the router judged the turn to need no facts.
  let retrieval = null as KnowledgeRetrieval | null;
  const retrieve = async () => {
    retrieval = await retrieveForReply(db, accountId, config, openQuestion);
    return knowledgeGateFailure(retrieval, config, openQuestion);
  };
  if (!route.skipKnowledge && !optOutWord) {
    const gap = await retrieve();
    if (gap) return gateOut(gap);
  }

  // The account-level prompt lines live adds. Conversation-only context
  // (flow step, triage notes) has no equivalent in a test; a caller
  // drafting for a real chat passes its campaign.
  const promptNotes = [
    ...autoReplyPromptNotes({
      partners: await enforcedPartnerBanks(accountId),
      triageNotes: [],
      openQuestion,
    }),
    ...(notes ?? []),
  ];
  const promptFor = () =>
    buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge: retrieval?.excerpts ?? [],
      strictGrounding: config.strictGrounding,
      notes: promptNotes,
      campaign: campaign ?? null,
    });
  let systemPrompt = promptFor();

  let generated = null as Awaited<ReturnType<typeof generateReply>> | null;
  const generate = async (model: string) => {
    try {
      generated = await generateReply({
        config,
        systemPrompt,
        messages,
        // Undefined is the account's own model.
        model: model === config.model ? undefined : model,
        purpose,
      });
    } catch (err) {
      generations.push({
        model,
        usage: err instanceof AiError ? (err.usage ?? null) : null,
      });
      throw err;
    }
    generations.push({ model, usage: generated.usage });
    return generated;
  };
  let escalationGap = null as RetrievalGateFailure | null;
  await generateOnRoute({
    route,
    accountModel: config.model,
    first: () => generate(route.model),
    escalate: async () => {
      // A turn that skipped knowledge is grounded before a bigger model
      // (an opt-out word has nothing to ground).
      if (retrieval === null && !optOutWord) {
        escalationGap = await retrieve();
        if (escalationGap) return true;
        systemPrompt = promptFor();
      }
      escalated = true;
      await generate(config.model);
      return true;
    },
  });
  if (escalationGap) return gateOut(escalationGap);
  const { text, handoff, usage } = generated!;

  if (optOutWord) {
    return {
      kind: 'model',
      // The model's closing line or nothing, never the configured
      // handoff message: they asked us to stop writing.
      reply: text,
      handoff: true,
      handoffReason: 'keyword',
      usage,
      excerpts: 0,
      ...(routed ? { routing: routingInfo() } : {}),
    };
  }

  return {
    kind: 'model',
    // A hand-over with no closing line of its own sends the configured
    // handoff message, as auto-reply does (or nothing).
    reply: text || (handoff ? (config.handoffMessage ?? '') : ''),
    handoff,
    handoffReason: handoff ? 'model' : null,
    usage,
    excerpts: retrieval?.excerpts.length ?? 0,
    ...(routed ? { routing: routingInfo() } : {}),
  };
}

/** A plain question, long enough for the retrieval gate to apply. */
const SEARCH_PROBE =
  'What documents do I need to open a business bank account?';
const SEARCH_PROBE_ATTEMPTS = 2;

/**
 * Whether the knowledge search is down in the way that hands every chat
 * over: the search fails (a refused embeddings key, a database error)
 * and the account answers only from knowledge (strict grounding or a
 * score floor). The same search and the same gate as a reply's.
 *
 * Asked before a chat-test run: with the search down every test ends in
 * the same hand-over, and each of those would still be graded. One more
 * try after a failure, so a single timeout refuses nothing. A search
 * that works and finds nothing close is not a failure.
 */
export async function knowledgeSearchFailing(args: {
  db: SupabaseClient;
  accountId: string;
  config: AiConfig;
}): Promise<boolean> {
  const { db, accountId, config } = args;
  for (let attempt = 0; attempt < SEARCH_PROBE_ATTEMPTS; attempt++) {
    const retrieval = await retrieveForReply(
      db,
      accountId,
      config,
      SEARCH_PROBE
    );
    if (!knowledgeGateFailure(retrieval, config, SEARCH_PROBE)?.errored) {
      return false;
    }
  }
  return true;
}
