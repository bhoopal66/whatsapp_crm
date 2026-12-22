import {
  checkReplyProof,
  proofDetail,
  proofFeedback,
  unknownAmounts,
} from './reply-proof';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  earlierQuestion,
  isNewestText,
  supersededDetail,
  unansweredSince,
} from './stranded';
import { salesChatOnce, type SalesChatCheck } from './not-sales-chat';
import { supabaseAdmin } from './admin-client';
import { loadAiConfig } from './config';
import { buildConversationContext } from './context';
import { retrieveKnowledgeScored, type KnowledgeRetrieval } from './knowledge';
import {
  ARABIZI_PROMPT_NOTE,
  expandArabiziQuery,
  looksArabizi,
} from '@/lib/translate/arabizi';
import { generateReply } from './generate';
import {
  aiBurstWaitMs,
  aiDispatchBudgetMs,
  aiRequestTimeoutMs,
  buildSystemPrompt,
} from './defaults';
import {
  buildHandoffSummary,
  describeHandoffReason,
  upperFirst,
  type AiHandoffReason,
} from './handoff';
import type { AiDispatchOutcome, AiReplyTier, AiRouteSource } from './outcomes';
import { matchEscalationKeyword } from './escalation';
import { logAiUsage, logFailedAiUsage } from './usage';
import { latestUserMessage } from './query';
import {
  enforcedPartnerBanks,
  guardrailFeedback,
  partnerBanksPromptLine,
  runGuardrailGate,
  runPassageGate,
  runTriageGate,
  turnsBefore,
  type PassageGateResult,
  type TriageGateResult,
  type TsRef,
} from './typesafe-gates';
import {
  isGreetingOrThanks,
  resolveTierModel,
  routeMessage,
  type RouteResult,
  type RouterModelConfig,
} from './router';
import { markOptedOut } from './opt-out';
import { optOutWordOf } from './opt-out-word';
import { containsSensitiveData } from '@/lib/kb/sensitive';
import {
  echoesRedaction,
  redactForProvider,
  redactOwnText,
} from './redact-input';
import { shortlistApprovedAnswers } from '@/lib/kb/shortlist';
import {
  decideApprovedAnswer,
  describeKbSelection,
  type KbCandidate as ApprovedCandidate,
} from '@/lib/kb/select-policy';
import { detectLanguage, getDecisionLayer } from '@/lib/typesafe';
import type { KbSelectInput, KbSelectJudgment } from '@/lib/typesafe';
import { KB_SELECT_DEADLINE_MS } from '@/lib/typesafe/checks/kb-select';
import { engineSendText } from '@/lib/flows/channel-send';
import {
  resolveAiReplyChannel,
  resolveChannelForSurface,
} from '@/lib/whatsapp/channels';
import type { WhatsAppProvider } from '@/lib/whatsapp/channels';
import { isLateMessage } from '@/lib/whatsapp/late-message';
import { AiError, type AiConfig, type ChatMessage } from './types';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { triggerMatches } from '@/lib/automations/engine';
import type { Automation } from '@/types';

/**
 * Name + body of the campaign a thread was stamped with (migration
 * 048), for the system prompt. The body is the template text with its
 * `{{n}}` placeholders left in — the per-recipient values aren't worth
 * a second lookup; the model only needs to know what was offered.
 * Best-effort: any failure returns `null` and the reply is generated
 * without campaign context rather than not at all.
 */
export async function loadCampaignContext(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string
): Promise<{ name: string; body: string | null } | null> {
  try {
    const { data: bc } = await db
      .from('broadcasts')
      .select('name, template_name, template_language')
      .eq('id', broadcastId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (!bc) return null;
    const { data: tpl } = await db
      .from('message_templates')
      .select('body_text')
      .eq('account_id', accountId)
      .eq('name', bc.template_name)
      .eq('language', bc.template_language)
      .limit(1)
      .maybeSingle();
    return { name: bc.name, body: tpl?.body_text ?? null };
  } catch (err) {
    console.error('[ai auto-reply] campaign context lookup failed:', err);
    return null;
  }
}

/**
 * Gate 2 — retrieval threshold (migration 052).
 *
 * Messages shorter than this many words skip the gate: "hi", "yes
 * please", "ok thanks" carry no question to ground, and handing every
 * greeting to a human would make the bot useless. The model still sees
 * them under the strict-grounding prompt, which forbids inventing facts.
 */
export const RETRIEVAL_GATE_MIN_WORDS = 4;

export interface RetrievalGateFailure {
  /** Human-readable clause for the handoff note. */
  detail: string;
  /** Best similarity seen, for the knowledge-gaps log (null = lexical). */
  bestScore: number | null;
  /** The search failed: an `error` hand-off, and no knowledge gap. */
  errored?: boolean;
}

/**
 * Decide whether retrieval was good enough to answer. Returns null when
 * the bot may proceed, or the failure to record when it must hand off.
 *
 * Pure, so the rule is testable without the dispatch harness:
 *   - gate off (`minScore` null) → proceed
 *   - no knowledge base at all → proceed (nothing to measure against;
 *     the strict-grounding prompt is the backstop)
 *   - short conversational turn → proceed
 *   - nothing retrieved → hand off
 *   - semantic best below the threshold → hand off
 *   - lexical-only hit (no score to compare) → proceed
 */
export function retrievalGateFailure(
  retrieval: KnowledgeRetrieval,
  minScore: number | null,
  question: string
): RetrievalGateFailure | null {
  if (minScore === null) return null;
  if (!retrieval.hasKnowledgeBase) return null;
  const words = question.trim().split(/\s+/).filter(Boolean).length;
  if (words < RETRIEVAL_GATE_MIN_WORDS) return null;

  if (retrieval.excerpts.length === 0) {
    return { detail: 'no matching excerpt', bestScore: null };
  }
  if (
    retrieval.bestSimilarity !== null &&
    retrieval.bestSimilarity < minScore
  ) {
    return {
      detail: `best similarity ${retrieval.bestSimilarity.toFixed(2)} < ${minScore.toFixed(2)}`,
      bestScore: retrieval.bestSimilarity,
    };
  }
  return null;
}

/**
 * Gate 2's other half: the search itself failed. With a floor or strict
 * grounding set the account asked for answers from its knowledge base
 * only, so an unsearchable one hands off (reason `error`) instead of
 * passing for an empty one, or letting an unscored full-text hit through.
 * Short conversational turns are exempt, as in `retrievalGateFailure`.
 * Pure. Without either setting nothing changes.
 */
export function retrievalErrored(
  retrieval: KnowledgeRetrieval,
  config: Pick<AiConfig, 'retrievalMinScore' | 'strictGrounding'>,
  question: string
): boolean {
  if (!retrieval.failed) return false;
  if (config.retrievalMinScore === null && !config.strictGrounding) {
    return false;
  }
  const words = question.trim().split(/\s+/).filter(Boolean).length;
  return words >= RETRIEVAL_GATE_MIN_WORDS;
}

/**
 * Gate 2 whole: the search failed (`retrievalErrored`, an `error`
 * hand-off) or found nothing close enough (`retrievalGateFailure`).
 * Null when the bot may answer. Shared with `simulateBotReply`.
 */
export function knowledgeGateFailure(
  retrieval: KnowledgeRetrieval,
  config: Pick<AiConfig, 'retrievalMinScore' | 'strictGrounding'>,
  question: string
): RetrievalGateFailure | null {
  return retrievalErrored(retrieval, config, question)
    ? {
        detail: 'Knowledge base search failed',
        bestScore: null,
        errored: true,
      }
    : retrievalGateFailure(retrieval, config.retrievalMinScore, question);
}

/**
 * The sensitive-data warning (migration 081) a customer turn gets instead
 * of any other answer, or null when it does not apply. Shared with
 * `simulateBotReply`.
 */
export function sensitiveDataReplyFor(
  config: Pick<AiConfig, 'sensitiveDataReply'>,
  customerTurn: string
): string | null {
  return config.sensitiveDataReply && containsSensitiveData(customerTurn)
    ? config.sensitiveDataReply
    : null;
}

/**
 * The line an escalation-keyword hand-over sends: the account's
 * escalation message (migration 396) when set, else the hand-off
 * message. Every other hand-off reason sends the hand-off message.
 * Shared with `simulateBotReply`.
 */
export function keywordHandoffMessage(
  config: Pick<AiConfig, 'escalationMessage' | 'handoffMessage'>
): string | null {
  return config.escalationMessage ?? config.handoffMessage;
}

/** The knowledge search for a reply. Shared with `simulateBotReply`. */
export function retrieveForReply(
  db: SupabaseClient,
  accountId: string,
  config: AiConfig,
  question: string
): Promise<KnowledgeRetrieval> {
  // Arabizi gets the search words for its banking terms.
  return retrieveKnowledgeScored(
    db,
    accountId,
    config,
    expandArabiziQuery(question)
  );
}

/**
 * What the customer's open turns ask. `openTurns`: every customer message
 * since our last one (however old: "Hi" after an unanswered "What are
 * FAB's charges?" still asks about FAB). When those are only greetings,
 * the question is an earlier one even if we spoke since: "What are FAB's
 * charges?", a hand-off farewell, then "Hi" and a person clicking Resume
 * & reply still asks about FAB. `greetingsOnly` is false when any such
 * message exists: the small tier and a skipped retrieval are for a true
 * first "hi". Pure; shared with `simulateBotReply`.
 */
export function openQuestionOf(
  messages: ChatMessage[],
  inboundText: string | null,
  question: string
): {
  openText: string;
  openQuestion: string;
  greetingsOnly: boolean;
} {
  const openTurns = openCustomerTurns(messages, inboundText);
  const openText = openTurns.join('\n') || question;
  const earlier = earlierCustomerQuestions(messages);
  const openQuestion =
    openTurns.length > 0 && openTurns.every(isGreetingOrThanks)
      ? [...earlier, ...openTurns].join('\n')
      : openText;
  const greetingsOnly =
    openTurns.slice(0, -1).every(isGreetingOrThanks) && earlier.length === 0;
  return { openText, openQuestion, greetingsOnly };
}

/**
 * The tier and model for this reply. A customer triage judged urgent or
 * ready to apply is worth more than the small model, and the facts: such
 * a turn is raised to the standard tier, with retrieval. So is an open
 * question that is not all greetings, or a greeting with an earlier
 * customer question anywhere in the context: the small tier and a
 * skipped retrieval are for a true first "hi" / "thanks" alone, and Jev
 * judges the newest turn, so the earlier ones get the heuristic. Pure;
 * shared with `simulateBotReply`.
 */
export function raiseSmallRoute(
  routed: RouteResult,
  config: RouterModelConfig,
  turn: { urgent: boolean; readyToApply: boolean; greetingsOnly: boolean }
): RouteResult {
  return routed.tier === 'small' &&
    (turn.urgent || turn.readyToApply || !turn.greetingsOnly)
    ? {
        ...routed,
        ...resolveTierModel(config, 'standard'),
        skipKnowledge: false,
      }
    : routed;
}

/**
 * The lines the bot's system prompt gets on top of the account's own:
 * the partner banks (only where the guardrail enforces them), TypeSafe
 * triage's notes and the Arabizi note. Shared with `simulateBotReply`.
 */
export function autoReplyPromptNotes(args: {
  partners: readonly string[] | null;
  triageNotes: readonly string[];
  openQuestion: string;
}): string[] {
  return [
    ...(args.partners ? [partnerBanksPromptLine(args.partners)] : []),
    ...args.triageNotes,
    ...(looksArabizi(args.openQuestion) ? [ARABIZI_PROMPT_NOTE] : []),
  ];
}

/**
 * Gate 3's escalation on uncertainty: at most one extra generation,
 * always on the account's own model (`escalate`), when
 *   a. the routed tier's model failed and `retriesOnAccountModel` allows
 *      a retry (the error is rethrown when it does not, or when
 *      `escalate` reports it could not run);
 *   b. the small tier, on a model of its own, asked for a person.
 * `first` is the generation on the routed model. Shared with
 * `simulateBotReply`.
 */
export async function generateOnRoute(args: {
  route: Pick<RouteResult, 'tier' | 'model'>;
  accountModel: string;
  first: () => Promise<{ handoff: boolean }>;
  /** Ground the turn and regenerate on the account's model; false when
   *  it could not run (the live dispatch's time budget). */
  escalate: () => Promise<boolean>;
  onRetry?: (err: unknown) => void;
}): Promise<void> {
  const { route, accountModel } = args;
  let first: { handoff: boolean };
  try {
    first = await args.first();
  } catch (err) {
    if (!retriesOnAccountModel(err, route.model, accountModel)) throw err;
    args.onRetry?.(err);
    if (!(await args.escalate())) throw err;
    // That was the one extra generation.
    return;
  }
  if (first.handoff && route.tier === 'small' && route.model !== accountModel) {
    await args.escalate();
  }
}

/**
 * The step a guided Flow is waiting on, handed over by the flow runner
 * when a customer types something off-script mid-flow
 * (`fallback_policy.on_unknown_reply: 'ai'`, migration 054). The bot
 * answers the message and steers the customer back to the options so
 * the run — which stays suspended on the same node — can continue.
 */
export interface AiFlowContext {
  flowName: string;
  /** The prompt text of the node the run is suspended on. */
  promptText: string;
  /**
   * The same text before `{{vars.…}}` interpolation — business-authored
   * only. The TypeSafe guardrail takes this as a trusted source, never
   * `promptText`: vars hold what the customer typed.
   */
  promptTemplate?: string;
  /** Visible titles of the buttons / list rows on that node. */
  options: string[];
}

export interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string;
  conversationId: string;
  contactId: string;
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string;
  /** Which number the inbound message arrived on. The bot only answers
   *  on the number the admin routed it to (see the provider gate). */
  inboundProvider: WhatsAppProvider;
  /**
   * The exact number the inbound arrived on (migration 060). With it the
   * gate compares numbers, not providers: an account can hold several
   * Whapi numbers, and "same provider" no longer means "same number".
   * Optional for older callers, which keep the provider comparison.
   */
  inboundChannelId?: string | null;
  /**
   * Present when the flow runner is asking on behalf of a suspended
   * run. The message-level automation gate is skipped in that case —
   * the run consumed the message, so no automation will answer it.
   */
  flowContext?: AiFlowContext | null;
  /**
   * True when the inbound was a button / list-row tap rather than typed
   * text. The tapped title is answered like any message, but an active
   * `interactive_reply` automation then counts as an auto-responder the
   * bot must stand down for (see the automation gate).
   */
  interactiveReply?: boolean;
  /**
   * The tapped button / list-row id. An `interactive_reply` automation
   * stands the bot down only when its `reply_ids` hold this id — the
   * same exact-id match the automation engine fires on.
   */
  interactiveReplyId?: string | null;
  /** The gateway id of the inbound message, carried into the TypeSafe
   *  decision log (063) so a decision can be traced to its message. */
  inboundMessageId?: string | null;
  /** The inbound's text (a media caption included). The bot's context
   *  holds text rows only, so a caption reaches the gates through this. */
  inboundText?: string | null;
  /** When the customer wrote it (ISO). One that reaches us late is left to a
   *  person; without it nothing counts as late. */
  messageAt?: string | null;
  /** A meaning trigger (`intent_match`) automation ran for this message
   *  just before the dispatch: it has answered, so the bot must not. The
   *  pipeline says so because only Jev can tell that one matches. */
  meaningTriggerActed?: boolean;
  /** The pipeline's one sales-chat decision for this message; without it
   *  the dispatch reads its own. */
  salesChat?: SalesChatCheck | null;
  /** Something else took this message (a Flow, a journey, a case rating):
   *  nothing is answered or recorded, unless it superseded a question
   *  nobody answered, which is flagged. Only set when the message closes
   *  a burst (`closesBurst`). */
  consumedBy?: string | null;
  /** Clock for the dispatch budget (`aiDispatchBudgetMs`). Tests only. */
  now?: () => number;
}

/**
 * What the bot did with the inbound, for the caller that has to decide
 * what happens next (today: the flow runner's `ai` fallback).
 *
 *   replied    — a reply went out; the thread stays with the bot
 *   handed_off — a gate fired or the cap was reached; the thread is now
 *                a human's (`ai_autoreply_disabled` set)
 *   superseded — inside a flow, a newer customer message arrived while
 *                the reply was written: its own dispatch answers both,
 *                so the caller must not answer this one
 *   skipped    — the bot is not eligible here (off, wrong number,
 *                human-owned thread, nothing to answer, throttled) and
 *                sent nothing; the caller should answer some other way
 */
export type AiReplyOutcome =
  'replied' | 'handed_off' | 'superseded' | 'skipped';

/** Why the bot must not message a contact (`contacts.*_at` stamps). */
type ContactBlock = 'do_not_contact' | 'opted_out';

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - there's nothing to reply to
 *   - the message arrived on a number other than the one the `ai_reply`
 *     surface is routed to (migration 046). A two-channel account can
 *     so run the bot on the Meta number alone and leave the Whapi
 *     number fully human — and a Meta-routed bot answering a Whapi
 *     inbound would in any case be refused: the customer never opened
 *     a service window on that number. Single-channel installs are
 *     unaffected (the route and the inbound are the same channel).
 *     With *Reply on every number* on (migration 079) the route is not
 *     consulted: the bot answers on the number the customer wrote to,
 *     unless a person pinned the chat to a different one.
 *   - *Campaign replies only* (migration 049) is on and the thread was
 *     never stamped by a broadcast reply.
 *
 * The per-conversation reply cap is NOT a silent no-op: once reached
 * the thread is handed to a human with reason `cap` (migration 054),
 * because a customer still writing after the bot's last allowed reply
 * must reach someone.
 *
 * Then three gates, in order, each of which hands the thread to a human
 * with a recorded reason instead of calling the model (migration 052):
 *   1. an escalation keyword in the latest customer message;
 *   2. the knowledge base has nothing above the retrieval threshold;
 *   3. the model itself emits the handoff sentinel — or the provider
 *      call fails, which is treated the same way rather than leaving
 *      the customer unanswered in silence.
 *
 * The TypeSafe decision layer (063, `typesafe-gates.ts`) adds three
 * more, each a no-op unless its check is enabled, out of shadow and
 * under an approved policy: triage after gate 1 (may hand off, or
 * restrict the bot to the knowledge base), the passage filter between
 * retrieval and gate 2, and the guardrail between the model and the
 * send (may hold or block the draft).
 *
 * Migration 081 adds two more. A sensitive-data warning, in either
 * answer mode: a message carrying an Emirates ID, a card number or an
 * IBAN gets the account's warning before gate 1, and nothing else. And
 * *Approved answers only* (`answerMode: 'approved'`): after triage the
 * bot sends one admin-approved answer verbatim, chosen by TypeSafe from
 * a lexical shortlist, or hands off — no retrieval, model or guardrail.
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs
): Promise<AiReplyOutcome> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundProvider,
    inboundChannelId,
    flowContext,
    interactiveReply = false,
    interactiveReplyId = null,
    inboundMessageId = null,
    inboundText = null,
    meaningTriggerActed = false,
    now = Date.now,
  } = args;
  // The dispatch runs inside an `after()` that the route's maxDuration
  // ends at 60 s. A generation is only started with room to finish and
  // hand off after it.
  const startedAt = now();
  const budgetMs = aiDispatchBudgetMs();
  /**
   * The provider timeout the next generation gets: the configured one,
   * cut to what is left of the budget less `GENERATION_RESERVE_MS` for
   * the send or hand-off after it. Null when that is under
   * `MIN_GENERATION_MS` (or a shorter configured timeout): the
   * generation is not started, because the runtime would kill it and
   * the customer would hear nothing, with nobody told.
   */
  const generationTimeoutMs = (): number | null => {
    const configured = aiRequestTimeoutMs();
    const left = budgetMs - (now() - startedAt) - GENERATION_RESERVE_MS;
    const timeoutMs = Math.min(configured, left);
    return timeoutMs >= Math.min(MIN_GENERATION_MS, configured)
      ? timeoutMs
      : null;
  };
  // TypeSafe checks in configured shadow cannot change the reply, so they
  // run off its path and are awaited in `finally` — still inside the
  // webhook's after(), never left floating.
  const shadowWork: Promise<unknown>[] = [];
  const tsRef: TsRef = {
    accountId,
    conversationId,
    contactId,
    messageId: inboundMessageId,
    defer: (work) => {
      shadowWork.push(work);
    },
  };

  // Set once the account's auto-reply is known to be on: from then on
  // every exit records why (migration 077), so "why didn't the bot
  // answer?" has an answer. An account with the bot off records nothing.
  let db: SupabaseClient | null = null;
  let recording = false;
  // Which tier this message was routed to and which model last generated
  // for it (null before any generation), for the `replied` and
  // `handed_off` records. Set once the router has answered.
  let routing: {
    tier: AiReplyTier;
    model: string | null;
    routeSource: AiRouteSource;
    escalated: boolean;
  } | null = null;
  const record = async (
    outcome: AiDispatchOutcome,
    detail: string | null = null
  ) => {
    if (recording && db) {
      const routed =
        outcome === 'replied' ||
        outcome === 'handed_off' ||
        outcome === 'held_for_review'
          ? routing
          : null;
      await recordOutcome(db, {
        accountId,
        conversationId,
        outcome,
        detail,
        ...routed,
      });
    }
  };
  const skip = async (
    outcome: AiDispatchOutcome,
    detail: string | null = null
  ): Promise<AiReplyOutcome> => {
    await record(outcome, detail);
    return 'skipped';
  };
  // Set once the chat is known to be the bot's to answer: from then on a
  // failure or a throttle leaves the customer with no answer and nobody
  // told, so those exits flag the chat.
  let botsChat = false;
  /**
   * Pin the chat as Important (migration 078) and ring the bell, once
   * until a person acts: nothing happens when it is already flagged, or
   * a person has taken the chat or paused the bot. The bot stays on.
   * Best-effort, never throws.
   */
  const flagUnanswered = async (reasonClause: string) => {
    if (!botsChat || !db) return;
    try {
      const { data, error } = await db
        .from('conversations')
        .update({ ai_attention_at: new Date().toISOString() })
        .eq('id', conversationId)
        .eq('ai_autoreply_disabled', false)
        .is('assigned_agent_id', null)
        .is('ai_attention_at', null)
        .select('id');
      if (error) throw new Error(error.message);
      if (!Array.isArray(data) || data.length === 0) return;
      await notifyHandoff(db, {
        accountId,
        conversationId,
        contactId,
        recipientId: null,
        reasonClause,
      });
    } catch (err) {
      console.error('[ai auto-reply] unanswered chat not flagged:', {
        conversationId,
        error: errorMessage(err),
      });
    }
  };

  /**
   * This message was answered elsewhere. A question of the same burst
   * that stood down for it (`skipped_superseded`) has then lost its
   * reply (stranded.ts): flag the chat. The outcome row goes first, so
   * a slower dispatch of that question still finds it; a message with no
   * dispatch of its own (`consumedBy`) writes it only for such a question.
   */
  const skipConsumed = async (
    dbc: SupabaseClient,
    detail: string
  ): Promise<AiReplyOutcome> => {
    if (!args.consumedBy) await record('skipped_automation', detail);
    const earlier = inboundMessageId
      ? await earlierQuestion(dbc, conversationId, inboundMessageId)
      : null;
    if (!earlier || !inboundMessageId) return 'skipped';
    // Unless a newer message yet came: its dispatch answers, or looks in
    // its turn.
    const isLost = async () =>
      (await isNewestText(dbc, conversationId, inboundMessageId)) &&
      (await unansweredSince(dbc, {
        accountId,
        conversationId,
        since: earlier.since,
        outcome: 'skipped_superseded',
      }));
    if (args.consumedBy) {
      if (!earlier.pending && !(await isLost())) return 'skipped';
      await record('skipped_automation', detail);
    }
    // The question's own dispatch waits this long before it stands down.
    const waitMs = aiBurstWaitMs();
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    if (await isLost()) {
      // A question only stands down in a chat that is the bot's.
      botsChat = true;
      await flagUnanswered(UNANSWERED_STRANDED);
    }
    return 'skipped';
  };

  try {
    db = supabaseAdmin();
    const dbc = db;

    const config = await loadAiConfig(dbc, accountId);
    if (!config || !config.autoReplyEnabled) return 'skipped';
    recording = true;
    if (args.consumedBy) {
      return skipConsumed(dbc, `${args.consumedBy} answered this message.`);
    }

    // A personal chat (a staff member's own number) is never the bot's:
    // stand down before the number lookup below, which would throw
    // `personal_chat`, and before any token is spent. Recorded as
    // `skipped_number` - the message is on a number the bot does not
    // answer. A read error stands the bot down (below).
    const chat = await (
      args.salesChat ??
      salesChatOnce(() => dbc, {
        conversationId,
        inboundChannelId: inboundChannelId ?? null,
      })
    )();
    if (chat.personal) {
      return skip(
        'skipped_number',
        'Personal chat: the bot never answers on a personal number.'
      );
    }

    // HR, IT and accounts chats are not the sales bot's either. Before
    // any spend, for a Flow's fallback too. A check that cannot be read
    // throws: recorded as `error`, and nothing is sent.
    if (chat.error) throw new Error(chat.error);
    if (chat.notSales) return skip('skipped_number', chat.notSales);

    // A number that was blocked or not linked hands over all it missed the
    // moment it is back. An answer to each of those at once is what gets it
    // blocked again, and hours later a person has to look at them anyway.
    if (isLateMessage(args.messageAt, now())) {
      // STOP counts all the same, only without the bot's closing line.
      const marked =
        optOutWordOf(inboundText ?? '') !== null &&
        (await markOptedOut(dbc, { accountId, contactId }));
      return skip(
        'skipped_late',
        `Written at ${args.messageAt}, more than an hour before it reached the CRM` +
          (marked ? '; marked opted-out.' : '.')
      );
    }

    // Which number the bot answers on (migration 079). Every send below
    // goes out on `replyChannelId` when it is set; unset, the send
    // resolves the `ai_reply` route itself, as before 079.
    let replyChannelId: string | undefined;
    // Every-number mode only: the number a person pinned the chat to
    // since the first read, when it is not `replyChannelId`.
    let pinnedElsewhere: () => Promise<string | null> = async () => null;
    if (config.replyOnAllNumbers && inboundChannelId) {
      // Every number: the bot follows the customer, like a person's
      // inbox reply — it answers on the number they wrote to, which on
      // Meta is also the 24h window they just opened. A person's pin
      // (061) still wins: answering a pinned chat from another number
      // would undo their choice, so the bot stays out of it.
      const { data: pinRow, error: pinErr } = await dbc
        .from('conversations')
        .select('send_channel_id')
        .eq('id', conversationId)
        .maybeSingle();
      if (pinErr) throw new Error(`conversation lookup: ${pinErr.message}`);
      const pinnedId =
        (pinRow?.send_channel_id as string | null | undefined) ?? null;
      if (pinnedId && pinnedId !== inboundChannelId) {
        return skip(
          'skipped_number',
          `This chat is pinned to number ${pinnedId} — a person chose it; ` +
            `this message came in on ${inboundProvider} number ${inboundChannelId}.`
        );
      }
      replyChannelId = inboundChannelId;
      pinnedElsewhere = async () => {
        // A person may pin the chat while the model is generating; the
        // first read above predates that. Fails open: a read error
        // leaves the reply to go out, as before this check existed.
        const { data, error } = await dbc
          .from('conversations')
          .select('send_channel_id')
          .eq('id', conversationId)
          .maybeSingle();
        if (error) {
          console.error('[ai auto-reply] pin re-read failed:', {
            conversationId,
            error: error.message,
          });
          return null;
        }
        const pinned =
          (data?.send_channel_id as string | null | undefined) ?? null;
        return pinned && pinned !== replyChannelId ? pinned : null;
      };
    } else {
      // Only answer on the bot's own number. Resolved here, before any
      // LLM spend, with the same lookup `engineSendText` will make.
      //
      // With the exact inbound number known, ask the same question the
      // send will answer (`resolveAiReplyChannel` — pin, explicit route,
      // thread number) and require it to BE that number: replying from
      // anywhere else lands outside Meta's 24h window, or on a number the
      // admin meant to keep human.
      const botChannel = inboundChannelId
        ? await resolveAiReplyChannel(dbc, accountId, conversationId)
        : await resolveChannelForSurface(dbc, accountId, 'ai_reply');
      if (
        inboundChannelId
          ? botChannel.id !== inboundChannelId
          : botChannel.provider !== inboundProvider
      ) {
        // Ids and providers only: the resolved channel carries credentials.
        return skip(
          'skipped_number',
          `The bot replies from ${botChannel.provider} number ${botChannel.id}; ` +
            `this message came in on ${inboundProvider}` +
            (inboundChannelId ? ` number ${inboundChannelId}` : '') +
            '.'
        );
      }
    }

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so when one of them fires on THIS message we stand down
    // to avoid double-texting the customer. A button tap also fires
    // `interactive_reply`, so for a tap that trigger counts too — an
    // automation-built menu answers its own buttons. (Relationship
    // triggers like `first_inbound_message` don't count — they're not
    // per-message auto-responders.) Not when a Flow is asking: the run
    // consumed the message, so those automations never see it.
    //
    // Matched with the engine's own `triggerMatches`, on the context the
    // pipeline hands the engine. Standing down for any active one, as
    // this once did, silenced the bot on every message of an account
    // whose one keyword rule matched none of them.
    // `new_message_received` matches every message, so an active one
    // still stands the bot down: it is an auto-responder.
    if (!flowContext) {
      if (meaningTriggerActed) {
        return skipConsumed(
          dbc,
          'A meaning-trigger automation answered this message.'
        );
      }
      const autoResponderTriggers = ['new_message_received', 'keyword_match'];
      if (interactiveReply || interactiveReplyId) {
        autoResponderTriggers.push('interactive_reply');
      }
      const { data: autoResponders, error: autoErr } = await dbc
        .from('automations')
        .select('id, name, trigger_type, trigger_config')
        .eq('account_id', accountId)
        .eq('is_active', true)
        .in('trigger_type', autoResponderTriggers);
      if (autoErr) throw new Error(`automations lookup: ${autoErr.message}`);
      const matched = ((autoResponders ?? []) as Automation[]).find((a) =>
        triggerMatches(a, {
          message_text: inboundText ?? '',
          interactive_reply_id: interactiveReplyId ?? undefined,
        })
      );
      if (matched) {
        return skipConsumed(
          dbc,
          `Automation “${matched.name ?? matched.id}” answers this message.`
        );
      }
    }

    const { data: conv, error: convErr } = await dbc
      .from('conversations')
      .select(
        'assigned_agent_id, ai_autoreply_disabled, ai_reply_count, campaign_broadcast_id, ai_paused_reason, ai_paused_at'
      )
      .eq('id', conversationId)
      .maybeSingle();
    if (convErr) throw new Error(`conversation lookup: ${convErr.message}`);
    if (!conv) return skip('skipped_nothing', 'Conversation not found.');
    if (conv.assigned_agent_id) {
      return skip('skipped_assigned'); // a human owns this thread
    }
    if (conv.ai_autoreply_disabled) {
      // Handed off / turned off here — unless an agent's reply paused it
      // and they have since been quiet for the account's resume window.
      const resumed = await autoResumeIfDue(dbc, conversationId, conv, config);
      if (!resumed) {
        return skip(
          'skipped_paused',
          conv.ai_paused_reason ? `Paused: ${conv.ai_paused_reason}.` : null
        );
      }
    }
    // Campaign replies only (migration 049): the thread must carry the
    // stamp `flagBroadcastReplyIfAny` writes when a customer answers a
    // broadcast. Everything else is left to the team.
    if (config.autoReplyCampaignOnly && !conv.campaign_broadcast_id) {
      return skip('skipped_campaign_only');
    }
    botsChat = true;

    // Bursts get one reply. A customer types "hi", then "I need a loan"
    // two seconds later; each inbound gets its own dispatch, and both
    // used to answer. Wait for them to finish, then only the dispatch
    // for the newest customer message carries on — and it answers the
    // whole burst (below). Before any TypeSafe or model spend. Not for
    // a Flow's fallback: the run is waiting on this exact message.
    // Only messages that get a dispatch of their own count: a photo with
    // no caption gets none, so it must not silence the text before it.
    const coalesce = !flowContext && Boolean(inboundMessageId);
    let newestAt: string | null = null;
    if (coalesce) {
      const waitMs = aiBurstWaitMs();
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const newest = await newestCustomerMessage(dbc, conversationId);
      newestAt = newest?.at ?? null;
      if (newest?.id && newest.id !== inboundMessageId) {
        const outcome = await skip(
          'skipped_superseded',
          supersededDetail(inboundText)
        );
        // Unless that message was already answered elsewhere, and looked
        // for this one before the row above was there.
        if (
          newestAt &&
          inboundText?.trim() &&
          !isGreetingOrThanks(inboundText) &&
          (await unansweredSince(dbc, {
            accountId,
            conversationId,
            since: newestAt,
            outcome: 'skipped_automation',
          }))
        ) {
          await flagUnanswered(UNANSWERED_STRANDED);
        }
        return outcome;
      }
    }

    // Read after the wait, so the burst is in it.
    const messages = await buildConversationContext(dbc, conversationId);
    if (messages.length === 0) return skip('skipped_nothing');
    // What the gates judge: the message that triggered THIS dispatch.
    // Coalesced, that is the burst it closes: every customer message
    // since our last one, so the reply addresses all of it. Otherwise
    // (the flow runner's fallback, callers with no message id) each
    // dispatch judges its own message — in a burst ("stop sending me
    // these" / "thanks") every message once, as it arrives, not the
    // newest stored one a slower dispatch would otherwise read for both.
    // A media caption is not in the text-only context, so it only
    // reaches the gates through `inboundText`. Callers that don't pass
    // it keep the latest customer message.
    const latest = latestUserMessage(messages);
    const customerTurn = coalesce
      ? burstTurn(messages, inboundText, newestAt) || latest
      : inboundText?.trim() || latest;
    const question = coalesce ? customerTurn : latest;
    // An opt-out word (`opt-out-word.ts`): the turn is only STOP or
    // unsubscribe. Past the checks above (the bot answers this chat),
    // the dispatch always ends in a hand-over, which stamps the contact,
    // and the one message they may still get is the bot's own closing
    // line (`optOutClosing`), never a configured hand-off message or
    // warning: they asked us to stop writing. A request in free text is
    // TypeSafe triage's to read (below).
    const optOutWord = optOutWordOf(customerTurn);
    let optOutClosing: string | null = null;
    /** Why a person has the chat, for their note. */
    const optOutReason = optOutWord
      ? `the customer wrote “${optOutWord}” and asked not to be messaged.`
      : null;
    // What the reply is FOR: every customer message since our last one,
    // however old — "Hi" after an unanswered "What are FAB's charges?"
    // still asks about FAB. The burst window above only bounds what this
    // dispatch judges (triage, keywords); retrieval, its gate and the
    // router read the open question, or a "Hi" retrieves nothing and the
    // model answers the earlier question blind.
    const { openText, openQuestion, greetingsOnly } = openQuestionOf(
      messages,
      inboundText,
      question
    );

    /** Why this contact must not be messaged; throws when unreadable. */
    const contactBlock = async (): Promise<ContactBlock | null> => {
      const { data, error } = await dbc
        .from('contacts')
        .select('do_not_contact_at, opted_out_at')
        .eq('id', contactId)
        .maybeSingle();
      if (error) throw new Error(`contact lookup: ${error.message}`);
      // No row: `engineSendText` refuses a contact that does not exist.
      const row = data as {
        do_not_contact_at?: string | null;
        opted_out_at?: string | null;
      } | null;
      if (row?.do_not_contact_at) return 'do_not_contact';
      if (row?.opted_out_at) return 'opted_out';
      return null;
    };

    /**
     * Why a write that requires the chat to still be the bot's found it
     * was not: re-read it. Null when it still looks like the bot's, or
     * can't be read.
     */
    const takenBy = async (): Promise<
      'skipped_assigned' | 'skipped_paused' | null
    > => {
      const { data, error } = await dbc
        .from('conversations')
        .select('assigned_agent_id, ai_autoreply_disabled')
        .eq('id', conversationId)
        .maybeSingle();
      if (error || !data) return null;
      const row = data as {
        assigned_agent_id: string | null;
        ai_autoreply_disabled: boolean | null;
      };
      if (row.assigned_agent_id) return 'skipped_assigned';
      if (row.ai_autoreply_disabled) return 'skipped_paused';
      return null;
    };

    /**
     * Stop auto-replying on this thread and hand it to a human: (a)
     * pause the bot here (sticky until re-enabled; reason `handoff`,
     * which auto-resume never lifts), (b) route the conversation to the
     * configured handoff agent — null leaves it in the shared queue —
     * (c) leave a short internal note with the reason so whoever picks
     * it up has context, and (d) ring the bell for whoever should pick
     * it up. Assigning fires the `on_conversation_assigned` trigger,
     * which already notifies the agent (`conversation_assigned`), so the
     * bell rings here only when the hand-off assigned nobody.
     *
     * `farewell` goes to the customer first so they aren't left with
     * silence — but only when a reply slot is free: the cap bounds
     * every bot message, farewell included, and a contact who must not
     * be messaged (`contactBlock`) gets none. A farewell that fails to
     * send must not stop the hand-off: the customer would then be
     * unanswered AND nobody told.
     *
     * `reasonText` replaces the reason clause when the code only
     * approximates it (a failed WhatsApp send is recorded as `error`,
     * which would otherwise read "AI provider error").
     *
     * `outcome` is what gets recorded: `held_for_review` when the
     * guardrail's held draft waits on the chat for a person, `error`
     * when the reply itself failed to send.
     *
     * `heldDraft` is that draft (Send / Edit / Discard in the inbox).
     *
     * The update applies only while the chat is still the bot's
     * (unpaused, unassigned). When a person took it over since it was
     * read, nothing is overwritten, no bell rings, and the outcome is
     * recorded as their `skipped_assigned` / `skipped_paused`.
     */
    const handOff = async (
      reason: AiHandoffReason,
      detail: string | null,
      farewell: string | null,
      reasonText: string | null = null,
      outcome: 'handed_off' | 'held_for_review' | 'error' = 'handed_off',
      heldDraft: string | null = null
    ): Promise<AiReplyOutcome> => {
      // An opt-out word: nothing but the bot's own closing line goes out.
      if (optOutWord && farewell !== optOutClosing) farewell = null;
      // A pin made during generation: skip only the farewell; the
      // hand-off itself proceeds.
      if (farewell && (await pinnedElsewhere())) {
        console.warn(
          '[ai auto-reply] hand-off farewell skipped: chat pinned to another number',
          { conversationId }
        );
        farewell = null;
      }
      // The opt-out watch (typesafe-watch.ts) reads this same message and
      // can stamp the contact while this dispatch runs. A read that fails
      // is no permission to send: the hand-off goes ahead without it.
      if (farewell) {
        try {
          if (await contactBlock()) farewell = null;
        } catch (err) {
          console.error('[ai auto-reply] hand-off farewell skipped:', {
            conversationId,
            error: errorMessage(err),
          });
          farewell = null;
        }
      }
      if (farewell) {
        const { data: claimed } = await dbc.rpc('claim_ai_reply_slot', {
          conversation_id: conversationId,
          max_replies: config.autoReplyMaxPerConversation,
        });
        if (claimed === true) {
          try {
            await engineSendText({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              text: farewell,
              aiGenerated: true,
              surface: 'ai_reply',
              channelId: replyChannelId,
            });
          } catch (err) {
            console.error('[ai auto-reply] handoff farewell failed:', {
              conversationId,
              reason,
              error: errorMessage(err),
            });
          }
        }
      }
      // An opt-out word stamps the contact (migration 076), whichever
      // gate handed the chat over. Only now: stamped earlier, the
      // closing line above would have been dropped as a message to a
      // contact who opted out. Best-effort, and an earlier stamp stays.
      if (optOutWord && (await markOptedOut(dbc, { accountId, contactId }))) {
        detail = detail ? `${detail}; marked opted-out` : 'marked opted-out';
      }
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
        reason,
        detail,
        reasonText,
      });
      const now = new Date().toISOString();
      const update: Record<string, unknown> = {
        ai_autoreply_disabled: true,
        ai_paused_reason: 'handoff',
        ai_paused_at: now,
        ai_handoff_summary: summary,
        ai_handoff_reason: reason,
        // Pins the chat as Important (migration 078) until a person acts
        // on it — assigning the hand-off agent below is not acting.
        ai_attention_at: now,
      };
      // In the same conditional update: a chat a person took meanwhile
      // gets neither the hand-off nor the draft, and a draft written for
      // an older message never replaces the one a newer hold left there
      // (that hold paused the chat).
      if (heldDraft) {
        update.ai_pending_draft = heldDraft;
        update.ai_pending_draft_at = now;
        // Migration 432: the chat card tells a held draft from an owner
        // draft by this (NULL reads as 'hold'); set so none goes stale.
        update.ai_pending_draft_source = 'hold';
      }
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId && !conv.assigned_agent_id) {
        update.assigned_agent_id = config.handoffAgentId;
      }
      // Only while the chat is still the bot's: a person who took it over
      // since it was read (assigned it, or paused the bot) keeps it, with
      // their own reason and assignee.
      const { data: updated, error: updErr } = await dbc
        .from('conversations')
        .update(update)
        .eq('id', conversationId)
        .eq('ai_autoreply_disabled', false)
        .is('assigned_agent_id', null)
        .select('id');
      if (!updErr && (!Array.isArray(updated) || updated.length === 0)) {
        // Taken over meanwhile: they need no bell, and this dispatch
        // handed nothing off.
        const taken = (await takenBy()) ?? 'skipped_paused';
        console.warn(
          `[ai auto-reply] conversation ${conversationId} was taken over before the ${reason} hand-off; left as it is.`
        );
        await record(taken, detail ? `${reason}: ${detail}` : reason);
        return 'handed_off';
      }
      if (updErr) {
        // The customer may already have had the farewell; without this
        // line a held draft and its note would vanish without a trace.
        console.error('[ai auto-reply] handoff update failed:', {
          conversationId,
          reason,
          error: updErr.message,
        });
      }
      // One bell per hand-off: an assignment that landed has rung it.
      if (!update.assigned_agent_id || updErr) {
        await notifyHandoff(dbc, {
          accountId,
          conversationId,
          contactId,
          recipientId: conv.assigned_agent_id ?? null,
          reasonClause: upperFirst(
            reasonText?.trim() || describeHandoffReason(reason, detail)
          ),
        });
      }
      await record(outcome, detail ? `${reason}: ${detail}` : reason);
      return 'handed_off';
    };

    /** Leave a contact who must not be messaged to a person, in silence. */
    const handOffBlocked = (block: ContactBlock) =>
      handOff(
        'triage',
        block === 'do_not_contact'
          ? 'contact is marked do not contact'
          : 'contact opted out',
        null,
        block === 'do_not_contact'
          ? 'This contact is marked do not contact.'
          : 'This contact opted out of messages.'
      );

    /**
     * Send one bot message to the customer: the opt-out and pin re-check, the atomic
     * reply-slot claim, the send, and a person told when the send fails.
     * Null once the message went out; otherwise the dispatch's outcome,
     * already recorded. The model's reply, the sensitive-data warning and
     * an approved answer all go out through here.
     */
    const sendReply = async (text: string): Promise<AiReplyOutcome | null> => {
      // Again: the opt-out may have been stamped during generation.
      const blockedNow = await contactBlock();
      if (blockedNow) return handOffBlocked(blockedNow);

      const pinnedNow = await pinnedElsewhere();
      if (pinnedNow) {
        return skip(
          'skipped_number',
          `This chat is pinned to number ${pinnedNow} — a person chose it; ` +
            `this message came in on ${inboundProvider} number ${inboundChannelId}.`
        );
      }

      // Atomically claim a reply slot: the cap check + increment happen in
      // one UPDATE, so concurrent inbounds can never overshoot the cap. If
      // another inbound just took the last slot, `claimed` is false and we
      // skip the send. (We consume a slot slightly before the send lands —
      // fail-safe: under-reply rather than over-reply.)
      const { data: claimed, error: claimErr } = await dbc.rpc(
        'claim_ai_reply_slot',
        {
          conversation_id: conversationId,
          max_replies: config.autoReplyMaxPerConversation,
        }
      );
      if (claimErr) {
        // A real error here (vs. losing the cap race) is almost always a
        // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
        // service role, or the migration not applied. Log it loudly: a
        // silent return makes "auto-reply never fires" undiagnosable.
        console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr);
        await flagUnanswered(UNANSWERED_ERROR);
        return skip('error', `claim_ai_reply_slot failed: ${claimErr.message}`);
      }
      if (claimed !== true) {
        // The claim also refuses a chat a person paused or took meanwhile;
        // only when it did neither did the cap race take the last slot.
        return skip((await takenBy()) ?? 'skipped_cap_race');
      }

      try {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text,
          aiGenerated: true,
          // Routed independently of the deterministic flow runner
          // (migration 046) — an admin can put the AI bot on one number and
          // flows on the other.
          surface: 'ai_reply',
          // Every-number mode (079): the number the gate chose.
          channelId: replyChannelId,
        });
      } catch (err) {
        // The slot is spent and the customer heard nothing. This used to
        // land in the catch-all as a silent skip with a log line; now a
        // person is told. No farewell: it would go out on the number that
        // just failed.
        const detail = `WhatsApp send failed: ${errorMessage(err)}`;
        console.error('[ai auto-reply] reply send failed:', err);
        // Recorded once, as the error it is.
        return handOff(
          'error',
          detail,
          null,
          `${detail.slice(0, 200)}.`,
          'error'
        );
      }
      return null;
    };

    // A contact marked do not contact (086) or opted out (076) gets no
    // bot message, the hand-off farewell included, so this comes before
    // every gate that can send one. A read that fails throws: an error,
    // never "not blocked".
    const blocked = await contactBlock();
    if (blocked) return handOffBlocked(blocked);

    // Reply cap (migration 054: a handoff, not silence). The bot has
    // said everything it may on this thread; a customer who is still
    // writing needs a person, so route the thread and leave the note
    // rather than let the message sit unanswered. Read here is a cheap
    // early-out — the authoritative check is the atomic claim below,
    // which can lose a race to a concurrent inbound; that one simply
    // sends nothing and the next message lands here.
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      return handOff(
        'cap',
        `${conv.ai_reply_count} of ${config.autoReplyMaxPerConversation}`,
        config.handoffMessage
      );
    }

    // Sensitive-data warning (migration 081, both answer modes): a
    // message carrying an Emirates ID, a card number or an IBAN gets the
    // account's warning and nothing else: no model, and no TypeSafe call
    // from this dispatch. The pipeline's opt-out watch
    // (typesafe-watch.ts) still triages the message, but only after
    // redact() has replaced the identifier.
    const sensitiveReply = sensitiveDataReplyFor(config, customerTurn);
    if (sensitiveReply) {
      // An opt-out word in the same turn wins: no warning to someone who
      // asked us to stop, and no model for a closing line either (the
      // turn carries the identifier). A person has the chat.
      if (optOutWord) return handOff('keyword', optOutWord, null, optOutReason);
      const unsent = await sendReply(sensitiveReply);
      if (unsent) return unsent;
      await record('replied', 'Sensitive-data warning sent');
      return 'replied';
    }

    // Gate 1 — escalation keywords. Deterministic and free: a refund /
    // complaint / legal message never reaches the model, whatever it
    // would have decided.
    const keyword = matchEscalationKeyword(
      customerTurn,
      config.escalationKeywords
    );
    if (keyword) {
      return handOff('keyword', keyword, keywordHandoffMessage(config));
    }

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount
    );
    if (!acctLimit.success) {
      // An opt-out word needs no model to be honoured: the chat goes to
      // a person now, without a closing line. (After a campaign is when
      // the limit is spent, and when customers write STOP.)
      if (optOutWord) return handOff('keyword', optOutWord, null, optOutReason);
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`
      );
      await flagUnanswered(
        'The AI agent reached its reply limit for the minute and did not ' +
          'answer. It is still on for this chat.'
      );
      return skip(
        'skipped_rate_limited',
        'The account-wide auto-reply rate limit was reached.'
      );
    }

    /**
     * Approved answers only (migration 081): send one admin-approved
     * answer word for word, or hand the chat to a person. Every doubt —
     * a failed lookup, TypeSafe unavailable or out of time, no answer
     * scoring high enough, a hand-off condition — ends with a person.
     *
     * The guardrail does not run here: it screens text a model wrote,
     * and an approved answer is text an admin approved verbatim.
     * Outcome details carry refs and scores only, never customer text.
     */
    const answerFromApproved = async (): Promise<AiReplyOutcome> => {
      const gapOut = async (detail: string) => {
        await logKnowledgeGap(dbc, {
          accountId,
          conversationId,
          question: openQuestion,
          bestScore: null,
        });
        return handOff('no_knowledge', detail, config.handoffMessage);
      };

      let shortlist: ApprovedCandidate[];
      try {
        shortlist = (
          await shortlistApprovedAnswers(dbc, accountId, openQuestion)
        ).map((r) => ({
          id: r.id,
          ref: r.ref,
          question: r.question,
          answerEn: r.answer_en,
          answerAr: r.answer_ar,
          handoffAfter: r.handoff_after,
        }));
      } catch (err) {
        console.error('[ai auto-reply] approved answers lookup failed:', err);
        return handOff(
          'error',
          `Approved answers lookup failed: ${errorMessage(err)}`,
          config.handoffMessage
        );
      }
      if (shortlist.length === 0) return gapOut('No approved answer matched');

      // What is left of the dispatch budget, less the reserve for the
      // send or hand-off after the judgment.
      const deadlineMs = Math.min(
        KB_SELECT_DEADLINE_MS,
        budgetMs - (now() - startedAt) - GENERATION_RESERVE_MS
      );
      if (deadlineMs < MIN_KB_SELECT_MS) {
        return handOff('error', 'AI ran out of time', config.handoffMessage);
      }
      const judgment = await judgeApprovedAnswers({
        accountId,
        message: openQuestion,
        recentTurns,
        candidates: shortlist.map((c) => ({
          question: c.question,
          answer: c.answerEn,
        })),
        deadlineMs,
      });
      if (!judgment.ok) {
        // Fail-safe: an answer nobody judged is never sent.
        return handOff(
          'error',
          `Approved-answer check unavailable (${judgment.errorCode})`,
          config.handoffMessage
        );
      }

      const decision = decideApprovedAnswer({
        language: detectLanguage(openQuestion),
        judgment,
        candidates: shortlist,
        minScore: config.approvedMinScore,
      });
      if (decision.kind === 'handoff') {
        return decision.reason === 'no_knowledge'
          ? gapOut(decision.detail)
          : handOff(decision.reason, decision.detail, config.handoffMessage);
      }

      // Verbatim: the approved text is never edited on its way out.
      const unsent = await sendReply(decision.text);
      if (unsent) return unsent;
      if (decision.thenHandOff) {
        // No farewell: the answer just sent was it.
        return handOff(
          'kb',
          `${describeKbSelection(decision)} hands the chat to a person`,
          null
        );
      }
      await record('replied', describeKbSelection(decision));
      return 'replied';
    };

    // TypeSafe triage (063): a request for a person, a complaint or an
    // opt-out goes to the team before any LLM spend. An opt-out gets no
    // farewell — they asked us to stop writing.
    //
    // Alongside it, the model router picks the tier that answers this
    // message (small / standard / large; `router.ts`), judging the same
    // customer turn. Both are one TypeSafe request at most and neither
    // throws, so they run together; a triage hand-off still wins.
    const journeyStage = flowContext
      ? 'guided_flow'
      : conv.campaign_broadcast_id
        ? 'campaign_reply'
        : 'open_conversation';
    const triageInput = { messages, question, customerTurn, journeyStage };
    const recentTurns = routeTurns(messages, openText);
    const triageHandOff = async (
      handoff: NonNullable<TriageGateResult['handoff']>
    ) => {
      // An acted-on opt-out stamps contacts.opted_out_at (migration
      // 076), which every broadcast skips when planned and when sent.
      // (An opt-out word is stamped by the hand-over itself, once.)
      const marked =
        handoff.optOut === 'record' &&
        !optOutWord &&
        (await markOptedOut(dbc, { accountId, contactId }));
      return handOff(
        'triage',
        marked ? `${handoff.detail}; marked opted-out` : handoff.detail,
        handoff.farewell ? config.handoffMessage : null
      );
    };

    if (config.answerMode === 'approved') {
      // Approved answers only (migration 081): nothing is generated, so
      // there is no tier to route to.
      const triage = await runTriageGate(tsRef, triageInput);
      routing = {
        tier: 'standard',
        model: null,
        routeSource: 'fixed',
        escalated: false,
      };
      if (triage.handoff) return triageHandOff(triage.handoff);
      // An opt-out word: nothing is generated in this mode, so there is
      // no closing line, and no approved answer is looked up for it.
      if (optOutWord) return handOff('keyword', optOutWord, null, optOutReason);
      return answerFromApproved();
    }

    const [triage, routed] = await Promise.all([
      runTriageGate(tsRef, triageInput),
      routeMessage({
        config,
        accountId,
        message: openQuestion,
        recentTurns,
        journeyStage,
        ctx: { inFlow: !!flowContext },
      }),
    ]);
    const route = raiseSmallRoute(routed, config, {
      urgent: triage.urgent,
      readyToApply: triage.readyToApply,
      greetingsOnly,
    });
    routing = {
      tier: route.tier,
      model: null,
      routeSource: route.source,
      escalated: false,
    };
    if (triage.handoff) return triageHandOff(triage.handoff);

    // Ground the reply in the account's knowledge base (best-effort),
    // screened by the TypeSafe passage filter (063) when it acts, for
    // the open question (above), not only the newest message. A
    // message the router judged to need no facts (a greeting, a thanks)
    // retrieves nothing — no embedding spend — and so has no excerpts
    // for the prompt or the guardrail, and no retrieval gate to clear,
    // unless it is escalated to a bigger model (below).
    const retrieve = async () =>
      runPassageGate(tsRef, {
        query: openQuestion,
        retrieval: await retrieveForReply(dbc, accountId, config, openQuestion),
      });
    // Gate 2 — retrieval threshold. When the knowledge base has nothing
    // close enough, hand off rather than let the model improvise, and
    // record the question so the KB can be extended.
    const gapIn = (p: PassageGateResult): RetrievalGateFailure | null =>
      knowledgeGateFailure(p.retrieval, config, openQuestion);
    const noKnowledge = async (gap: RetrievalGateFailure) => {
      if (gap.errored) {
        return handOff('error', gap.detail, config.handoffMessage);
      }
      await logKnowledgeGap(dbc, {
        accountId,
        conversationId,
        question: openQuestion,
        bestScore: gap.bestScore,
      });
      return handOff('no_knowledge', gap.detail, config.handoffMessage);
    };

    // An opt-out word has no facts to ground: no search, no gate.
    let skippedKnowledge = route.skipKnowledge || !!optOutWord;
    let passages: PassageGateResult = skippedKnowledge
      ? NO_PASSAGES
      : await retrieve();
    const gap = skippedKnowledge ? null : gapIn(passages);
    if (gap) return noKnowledge(gap);

    const campaign = conv.campaign_broadcast_id
      ? await loadCampaignContext(dbc, accountId, conv.campaign_broadcast_id)
      : null;

    // The account's partner banks (Settings → AI Agents → Safety checks, 078):
    // the safety check blocks any other bank, so the model is told the
    // list up front rather than finding out through a blocked draft.
    // Only where the guardrail acts — elsewhere nothing enforces it.
    const partners = await enforcedPartnerBanks(accountId);
    const promptNotes = autoReplyPromptNotes({
      partners,
      triageNotes: triage.promptNotes,
      openQuestion,
    });

    const promptFor = (p: PassageGateResult) =>
      buildSystemPrompt({
        userPrompt: config.systemPrompt,
        mode: 'auto_reply',
        knowledge: p.knowledge,
        conflictingKnowledge: p.conflicts,
        campaign,
        // A step's wording can quote what the customer answered earlier
        // in the flow.
        flow: flowContext
          ? {
              ...flowContext,
              promptText: redactOwnText(flowContext.promptText),
            }
          : null,
        // A message that tried to steer the assistant is answered from
        // the knowledge base only (TypeSafe triage, 063).
        strictGrounding: config.strictGrounding || triage.restricted,
        notes: promptNotes,
      });
    let systemPrompt = promptFor(passages);

    /**
     * A turn that skipped knowledge, about to move onto a bigger model:
     * retrieve now and rebuild the prompt with the excerpts, so that
     * model is not answering blind. Returns the retrieval gate's
     * failure when the knowledge base has nothing close enough.
     */
    const groundForEscalation =
      async (): Promise<RetrievalGateFailure | null> => {
        if (!skippedKnowledge || optOutWord) return null;
        skippedKnowledge = false;
        passages = await retrieve();
        const failed = gapIn(passages);
        if (!failed) systemPrompt = promptFor(passages);
        return failed;
      };

    // Gate 3 — the model: the routed tier's. A provider failure (bad
    // key, rate limit, timeout) is a handoff too: the alternative is a
    // customer who wrote in and never hears back, with nobody told.
    //
    // Escalate on uncertainty, at most one extra generation per
    // dispatch, always on the account's own model (`config.model`):
    //   a. a tier model that differs from it failed, for a reason that
    //      is not the key or the rate limit (shared by every model on
    //      the key) — a retired or mistyped tier model, a timeout;
    //   b. the small tier asked for a person — a greeting the cheap
    //      model could not place is worth the account's model's look
    //      before a human is paged.
    // A turn that skipped knowledge is grounded before either.
    const generate = async (
      model: string,
      timeoutMs: number,
      prompt: string = systemPrompt
    ) => {
      routing = { ...routing!, model };
      const result = await generateReply({
        config,
        systemPrompt: prompt,
        messages,
        model,
        timeoutMs,
      }).catch(async (err) => {
        // Billed even when the answer was cut off or empty.
        await logFailedAiUsage(() => dbc, err, {
          accountId,
          conversationId,
          mode: 'auto_reply',
          provider: config.provider,
          model,
        });
        throw err;
      });
      // Record token spend on the account's BYO key, per generation and
      // under the model that produced it. Fire-and-forget so it never
      // adds latency to the customer-facing send: `logAiUsage` swallows
      // its own errors, so the floating promise can't reject. Logged
      // regardless of handoff — the provider call happened either way.
      void logAiUsage(dbc, {
        accountId,
        conversationId,
        mode: 'auto_reply',
        provider: config.provider,
        model,
        usage: result.usage,
      });
      return result;
    };
    const escalate = (model: string, timeoutMs: number, prompt?: string) => {
      routing = { ...routing!, escalated: true };
      return generate(model, timeoutMs, prompt);
    };
    let generated: Awaited<ReturnType<typeof generateReply>> | null = null;
    let escalationGap: RetrievalGateFailure | null = null;
    /**
     * The escalation: ground the turn, then regenerate on the account's
     * model. False when the budget has no room for it (before or after
     * the retrieval); the caller then goes on as if it were not allowed.
     */
    const escalateOnAccountModel = async (): Promise<boolean> => {
      if (generationTimeoutMs() === null) return false;
      escalationGap = await groundForEscalation();
      if (escalationGap) return true;
      const timeoutMs = generationTimeoutMs();
      if (timeoutMs === null) return false;
      generated = await escalate(config.model, timeoutMs);
      return true;
    };
    const firstTimeoutMs = generationTimeoutMs();
    if (firstTimeoutMs === null) {
      return handOff('error', 'AI ran out of time', config.handoffMessage);
    }
    try {
      await generateOnRoute({
        route,
        accountModel: config.model,
        first: async () =>
          (generated = await generate(route.model, firstTimeoutMs)),
        escalate: escalateOnAccountModel,
        onRetry: (err) =>
          console.warn(
            `[ai auto-reply] ${route.tier} model ${route.model} failed (${errorMessage(err)}); retrying on ${config.model}.`
          ),
      });
    } catch (err) {
      console.error('[ai auto-reply] provider call failed:', err);
      return handOff('error', errorMessage(err), config.handoffMessage);
    }
    if (escalationGap) return noKnowledge(escalationGap);
    let { text, handoff } = generated!;

    // TypeSafe guardrail (063): any free text the model wrote is
    // screened before it can reach the customer — the reply, or the
    // closing line it put before a handoff marker. It checks the draft
    // against every source the prompt gave the model: the knowledge
    // excerpts, and the business's own text (instructions, the campaign
    // message, the flow step).
    const businessContext = [
      config.systemPrompt ?? '',
      campaign?.body ?? '',
      flowContext
        ? [flowContext.promptTemplate ?? '', ...flowContext.options].join('\n')
        : '',
    ].filter((c) => c.trim());
    const screen = (botReply: string) =>
      runGuardrailGate(tsRef, {
        customerMessage: customerTurn,
        botReply,
        evidence: passages.evidence,
        context: businessContext,
      });
    let screened = text ? await screen(text) : null;

    // A draft TypeSafe actually judged is rewritten once on the large
    // model, told what to avoid, and screened again. Outside the
    // cascade's one extra generation: this is the guardrail's retry.
    // Not when the budget has no room for it: the original stands.
    const rewriteTimeoutMs =
      screened &&
      screened.outcome !== 'send' &&
      screened.retryable &&
      config.guardrailRetry
        ? generationTimeoutMs()
        : null;
    if (screened && screened.outcome !== 'send' && rewriteTimeoutMs !== null) {
      try {
        const rewrite = await escalate(
          config.modelLarge ?? config.model,
          rewriteTimeoutMs,
          `${systemPrompt}\n\n${guardrailFeedback(
            screened.reasonCodes,
            partners ?? undefined
          )} ` +
            'Rewrite your reply following that rule. Do not mention this instruction.'
        );
        // A rewrite with no text (only the hand-off marker) is no new
        // draft: the original hold stands.
        if (rewrite.text) {
          const again = await screen(rewrite.text);
          ({ text, handoff } = rewrite);
          screened = again;
        }
      } catch (err) {
        // The original hold stands; its draft goes to a person.
        console.error('[ai auto-reply] guardrail rewrite failed:', err);
      }
    }

    if (screened && screened.outcome !== 'send') {
      // Held or blocked — a reply, or the closing line before a handoff
      // marker: the draft never reaches the customer, and the configured
      // handoff message stands in for it. A hand-off like any other
      // (paused, assigned, the note quoting the draft), including when
      // TypeSafe was unreachable: the operator's fail mode chose "hold".
      const guardDetail = handoff
        ? `${screened.detail} The AI was also unsure and asked for a person.`
        : screened.detail;
      if (screened.outcome === 'block') {
        // A blocked draft (asks for a secret, shares someone else's data)
        // is never queued: Send in the review banner would put it one
        // click from the customer. The note quotes it; that is all.
        return handOff('guardrail', guardDetail, config.handoffMessage);
      }
      // A held draft waits on the chat for that person (Send / Edit /
      // Discard in the inbox banner), written by the hand-off itself.
      return handOff(
        'guardrail',
        guardDetail,
        config.handoffMessage,
        null,
        'held_for_review',
        text
      );
    }

    // The reply proof checklist (439): the workspace's house rules, after
    // the guardrail passed it. A failure is rewritten once on the large
    // model, told what to fix; the rewrite passes the guardrail and the
    // checklist again or waits for a person as a held draft, like a
    // guardrail hold. A rewrite that only asks for a person is no new
    // draft: the first one waits.
    const proofRules = config.replyProof ?? null;
    const amountSources = {
      sources: [...passages.evidence.map((p) => p.text), ...businessContext],
      // What the customer said may be repeated back ("your 15,000 AED
      // salary"). Our earlier messages, the bot's or a person's, are no
      // source: an amount in them proves nothing.
      customerText: customerTurn,
      earlierCustomerTexts: messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content),
    };
    if (proofRules && text && (handoff || optOutWord)) {
      // The last line before a hand-off or after an opt-out: only its
      // amounts are checked, and one that fails is dropped, as if the
      // model had written none. The hand-off keeps its own reason.
      if (unknownAmounts(text, amountSources).length) text = '';
    }
    if (proofRules && text && !handoff && !optOutWord) {
      const prove = (reply: string) =>
        checkReplyProof({
          ...amountSources,
          reply,
          rules: proofRules,
        });
      let failures = prove(text);
      const proofTimeoutMs = failures.length ? generationTimeoutMs() : null;
      if (failures.length && proofTimeoutMs !== null) {
        try {
          const rewrite = await escalate(
            config.modelLarge ?? config.model,
            proofTimeoutMs,
            `${systemPrompt}\n\n${proofFeedback(failures)}\n` +
              'Rewrite your reply following those rules. Do not mention this instruction.'
          );
          if (rewrite.text && !rewrite.handoff) {
            const again = await screen(rewrite.text);
            if (again && again.outcome !== 'send') {
              // The rewrite broke a safety rule the first draft kept:
              // a person takes the chat, as for any guardrail hold.
              return again.outcome === 'block'
                ? handOff('guardrail', again.detail, config.handoffMessage)
                : handOff(
                    'guardrail',
                    again.detail,
                    config.handoffMessage,
                    null,
                    'held_for_review',
                    rewrite.text
                  );
            }
            text = rewrite.text;
            failures = prove(text);
          }
        } catch (err) {
          // The first draft stands, failures and all: a person reviews it.
          console.error('[ai auto-reply] proof rewrite failed:', err);
        }
      }
      if (failures.length) {
        return handOff(
          'guardrail',
          proofDetail(failures),
          config.handoffMessage,
          null,
          'held_for_review',
          text
        );
      }
    }

    if (text && echoesRedaction(text)) {
      // The model quoted a mask (redact-input.ts) back; the customer must
      // never read "[EID]", and the bot does not know the real value.
      // In an opt-out closing line too: dropped, and the hand-over stays
      // the word's.
      if (optOutWord) return handOff('keyword', optOutWord, null, optOutReason);
      return handOff(
        'model',
        'The reply needed a masked number',
        config.handoffMessage
      );
    }

    if (optOutWord) {
      // The model's one line ("you won't receive any more messages from
      // us") goes out, or nothing, and a person has the chat. The rule
      // is the CRM's, not the prompt's: a small model often leaves the
      // hand-off marker off this line and would go on answering.
      optOutClosing = text || null;
      return handOff('keyword', optOutWord, optOutClosing, optOutReason);
    }

    if (handoff || !text) {
      // The model can't (or shouldn't) answer. A closing line it put
      // before the marker ("a relationship manager will contact you")
      // still goes out first; with none, the configured handoff message
      // does, so the customer is not left waiting in silence.
      return handOff('model', null, text || config.handoffMessage);
    }

    // A Flow's fallback is not coalesced above, so each message of a burst
    // is generated for. Only the newest one's reply goes out: it was
    // written with the whole thread in view.
    if (flowContext && inboundMessageId) {
      const newest = await newestCustomerMessage(dbc, conversationId);
      if (newest?.id && newest.id !== inboundMessageId) {
        await record('skipped_superseded', supersededDetail(inboundText));
        return 'superseded';
      }
    }

    const unsent = await sendReply(text);
    if (unsent) return unsent;
    await record('replied');
    return 'replied';
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err);
    await record('error', errorMessage(err));
    await flagUnanswered(UNANSWERED_ERROR);
    return 'skipped';
  } finally {
    if (shadowWork.length) await Promise.allSettled(shadowWork);
  }
}

/** The bell text when a dispatch failed; the error itself is recorded. */
const UNANSWERED_ERROR =
  'The AI agent failed and did not answer. It is still on for this chat.';

/** The bell text when the message a question stood down for never got
 *  to the AI agent. */
const UNANSWERED_STRANDED =
  'The customer asked something just before a message that was answered ' +
  'automatically, and the AI agent did not answer it. It is still on for ' +
  'this chat.';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Kept back from a generation's timeout for the send or hand-off. */
export const GENERATION_RESERVE_MS = 5_000;

/** A generation given less than this is not started. */
export const MIN_GENERATION_MS = 8_000;

/** Turns before the customer's message the router sees. */
const ROUTE_TURNS = 6;

/** The turns before the open text, as the router and triage see them.
 *  Shared with `simulateBotReply`. */
export function routeTurns(
  messages: ChatMessage[],
  openText: string
): { from: 'customer' | 'business'; text: string }[] {
  return turnsBefore(messages, openText)
    .slice(-ROUTE_TURNS)
    .map((m) => ({
      from: m.role === 'user' ? ('customer' as const) : ('business' as const),
      text: m.content,
    }));
}

/** An approved-answer judgment given less than this is not started. */
export const MIN_KB_SELECT_MS = 1_500;

/**
 * The approved-answers selection judgment, from the process-wide
 * decision layer. No layer (invalid TS_* configuration) is unavailable,
 * like an install without an API key; the caller hands off either way.
 */
async function judgeApprovedAnswers(
  input: KbSelectInput
): Promise<KbSelectJudgment> {
  const ts = getDecisionLayer();
  if (!ts) return { ok: false, errorCode: 'DISABLED', latencyMs: 0 };
  try {
    return await ts.kbSelect(input);
  } catch {
    return { ok: false, errorCode: 'UNKNOWN', latencyMs: 0 };
  }
}

/** What the prompt and the guardrail get when retrieval is skipped. */
const NO_PASSAGES: PassageGateResult = {
  knowledge: [],
  conflicts: [],
  evidence: [],
  retrieval: {
    excerpts: [],
    passages: [],
    bestSimilarity: null,
    hasKnowledgeBase: false,
  },
};

/**
 * Whether a failed generation on a routed tier's model is retried once
 * on the account's own model (escalation case a). Only a provider error
 * on a DIFFERENT model: a bad key or a rate limit holds for every model
 * on the key, and anything that is not an `AiError` is not the model's.
 */
export function retriesOnAccountModel(
  err: unknown,
  triedModel: string,
  accountModel: string
): boolean {
  return (
    err instanceof AiError &&
    triedModel !== accountModel &&
    err.code !== 'invalid_key' &&
    err.code !== 'rate_limited' &&
    // The daily spend cap is the account's, not the model's.
    err.code !== 'ai_spend_cap'
  );
}

/**
 * How far before the newest customer message a burst reaches. Without a
 * bound, "every customer message since our last one" also takes in an
 * old message nobody answered — one that sat through a silent hand-off,
 * say — and the gates judge it again: its escalation keyword hands the
 * thread off a second time, days later, on a customer's "thanks".
 */
export const BURST_JOIN_WINDOW_MS = 120_000;

/**
 * The customer turn a coalesced dispatch answers: every customer
 * message since the last message of ours that arrived within
 * `BURST_JOIN_WINDOW_MS` before the newest one (`newestAt`, else the
 * last in the context), oldest first, one per line — plus the
 * triggering message's text when the text-only context lacks it (a
 * media caption). Empty when the context ends on our message. A message
 * with no timestamp is kept.
 */
export function burstTurn(
  messages: ChatMessage[],
  inboundText: string | null,
  newestAt: string | null = null
): string {
  const run: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role !== 'user') break;
    run.unshift(messages[i]!);
  }
  const anchor = Date.parse(newestAt ?? run[run.length - 1]?.at ?? '');
  const tail = run
    .filter((m) => {
      const at = Date.parse(m.at ?? '');
      return (
        !Number.isFinite(anchor) ||
        !Number.isFinite(at) ||
        anchor - at <= BURST_JOIN_WINDOW_MS
      );
    })
    .map((m) => m.content.trim());
  const caption = inboundText?.trim();
  if (caption && !tail.includes(caption)) tail.push(caption);
  return tail.filter(Boolean).join('\n');
}

/** At most this many of the newest open customer turns are kept… */
export const OPEN_TURNS_MAX = 5;
/** …and at most this many characters of them (newest kept). */
export const OPEN_TURNS_MAX_CHARS = 1_000;

/**
 * The open customer turns: every customer message after our last one in
 * the context, oldest first — NOT bounded by `BURST_JOIN_WINDOW_MS`, so
 * a question that sat through a hand-off is still open when the customer
 * writes "Hi" later. Plus the triggering message's text when the
 * text-only context lacks it (a media caption). Capped to the newest
 * `OPEN_TURNS_MAX` turns and `OPEN_TURNS_MAX_CHARS` characters joined
 * (a newest turn longer than that alone is cut to fit). Empty when the
 * context ends on ours.
 */
export function openCustomerTurns(
  messages: ChatMessage[],
  inboundText: string | null = null
): string[] {
  const run: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role !== 'user') break;
    const text = messages[i]!.content.trim();
    if (text) run.unshift(text);
  }
  const caption = inboundText?.trim();
  if (caption && !run.includes(caption)) run.push(caption);
  const kept: string[] = [];
  let chars = 0;
  for (let i = run.length - 1; i >= 0 && kept.length < OPEN_TURNS_MAX; i--) {
    // A newline joins each kept turn to the next.
    const cost = run[i]!.length + (kept.length ? 1 : 0);
    if (chars + cost > OPEN_TURNS_MAX_CHARS) {
      if (kept.length === 0) kept.push(run[i]!.slice(0, OPEN_TURNS_MAX_CHARS));
      break;
    }
    kept.unshift(run[i]!);
    chars += cost;
  }
  return kept;
}

/** At most this many earlier customer questions extend a greeting. */
export const EARLIER_QUESTIONS_MAX = 2;

/**
 * The newest (up to `EARLIER_QUESTIONS_MAX`) customer messages BEFORE the
 * open turns that are not a greeting / thanks / acknowledgement, oldest
 * first — whatever we said after them (an answer, a hand-off farewell).
 * At most `OPEN_TURNS_MAX_CHARS` joined, newest kept (one longer than
 * that alone is cut to fit). Empty for a true first "hi".
 */
export function earlierCustomerQuestions(messages: ChatMessage[]): string[] {
  let i = messages.length - 1;
  // Skip the open run (the customer's messages since our last one).
  while (i >= 0 && messages[i]!.role === 'user') i--;
  const kept: string[] = [];
  let chars = 0;
  for (; i >= 0 && kept.length < EARLIER_QUESTIONS_MAX; i--) {
    const m = messages[i]!;
    const text = m.content.trim();
    if (m.role !== 'user' || !text || isGreetingOrThanks(text)) continue;
    const cost = text.length + 1;
    if (chars + cost > OPEN_TURNS_MAX_CHARS) {
      if (kept.length === 0) kept.push(text.slice(0, OPEN_TURNS_MAX_CHARS));
      break;
    }
    kept.unshift(text);
    chars += cost;
  }
  return kept;
}

/** How many recent captioned customer messages the burst check reads. */
const NEWEST_SCAN = 20;

/**
 * The gateway id (`messages.message_id`) and `created_at` of the
 * conversation's newest customer message that gets a dispatch of its
 * own: one with text (`content_text`, a media caption included), as the
 * inbound pipeline dispatches only a non-blank one. A caption-less photo
 * sent after a question must not supersede it, or nobody answers. Null
 * when it can't be read or none is found: the dispatch then answers
 * rather than risk nobody answering.
 */
async function newestCustomerMessage(
  db: SupabaseClient,
  conversationId: string
): Promise<{ id: string | null; at: string | null } | null> {
  const { data, error } = await db
    .from('messages')
    .select('message_id, created_at, content_text')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .not('content_text', 'is', null)
    .order('created_at', { ascending: false })
    .limit(NEWEST_SCAN);
  if (error) {
    console.error('[ai auto-reply] newest message lookup failed:', error);
    return null;
  }
  const row = (
    (data ?? []) as {
      message_id: string | null;
      created_at: string | null;
      content_text: string | null;
    }[]
  ).find((m) => m.content_text?.trim());
  return row ? { id: row.message_id, at: row.created_at } : null;
}

/**
 * Lift an `agent_reply` pause (migration 077) once the agents have been
 * quiet for `autoResumeMinutes`. True when this call lifted it.
 *
 * Never a `take_over` or `handoff` pause — a person chose those — and
 * never while someone is assigned. Compare-and-set on the `ai_paused_at`
 * that was read: an agent replying in the meantime refreshes it (the
 * 077 trigger), and then the chat stays paused.
 */
async function autoResumeIfDue(
  db: SupabaseClient,
  conversationId: string,
  conv: {
    assigned_agent_id: string | null;
    ai_paused_reason: string | null;
    ai_paused_at: string | null;
  },
  config: AiConfig
): Promise<boolean> {
  const minutes = config.autoResumeMinutes;
  if (!minutes || conv.ai_paused_reason !== 'agent_reply') return false;
  if (conv.assigned_agent_id || !conv.ai_paused_at) return false;
  const pausedAt = Date.parse(conv.ai_paused_at);
  if (!Number.isFinite(pausedAt)) return false;
  if (Date.now() - pausedAt < minutes * 60_000) return false;
  const { data, error } = await db
    .from('conversations')
    .update({
      ai_autoreply_disabled: false,
      ai_paused_reason: null,
      ai_paused_at: null,
    })
    .eq('id', conversationId)
    .eq('ai_paused_reason', 'agent_reply')
    .eq('ai_paused_at', conv.ai_paused_at)
    .is('assigned_agent_id', null)
    .select('id');
  if (error) {
    console.error('[ai auto-reply] auto-resume failed:', error);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

/**
 * Ring the bell for a hand-off that assigned nobody (migration 077, type
 * `ai_handoff`): the chat's assignee, else every active owner and admin
 * — a hand-off nobody hears about leaves the customer as unanswered as
 * no hand-off. Best-effort: logged, never thrown, never blocks the
 * hand-off.
 */
export async function notifyHandoff(
  db: SupabaseClient,
  args: {
    accountId: string;
    conversationId: string;
    contactId: string;
    recipientId: string | null;
    reasonClause: string;
  }
): Promise<void> {
  try {
    let recipients: string[];
    if (args.recipientId) {
      recipients = [args.recipientId];
    } else {
      const { data, error } = await db
        .from('profiles')
        .select('user_id')
        .eq('account_id', args.accountId)
        .in('account_role', ['owner', 'admin'])
        .is('deactivated_at', null);
      if (error) throw new Error(error.message);
      recipients = ((data ?? []) as { user_id: string }[]).map(
        (p) => p.user_id
      );
    }
    if (recipients.length === 0) return;

    const { data: contact } = await db
      .from('contacts')
      .select('name, phone')
      .eq('id', args.contactId)
      .eq('account_id', args.accountId)
      .maybeSingle();
    const c = contact as { name: string | null; phone: string | null } | null;
    const who = c?.name?.trim() || c?.phone?.trim() || 'a customer';

    const { error } = await db.from('notifications').insert(
      recipients.map((userId) => ({
        account_id: args.accountId,
        user_id: userId,
        type: 'ai_handoff',
        // The bell opens the chat from conversation_id (/inbox?c=…).
        conversation_id: args.conversationId,
        contact_id: args.contactId,
        actor_user_id: null,
        title: `The AI agent handed over the chat with ${who}`,
        body: args.reasonClause,
      }))
    );
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error('[ai auto-reply] hand-off notification failed:', {
      conversationId: args.conversationId,
      error: errorMessage(err),
    });
  }
}

/**
 * Record what one dispatch did (migration 077): the conversation's
 * `ai_last_outcome` / `_detail` / `_at`, and an `ai_reply_events` row.
 * Best-effort and never throws — a lost record must not cost a reply.
 * `tier` / `model` / `routeSource` / `escalated` describe which model
 * answered, for the routed reply path.
 */
export async function recordOutcome(
  db: SupabaseClient,
  args: {
    accountId: string;
    conversationId: string;
    outcome: AiDispatchOutcome;
    detail?: string | null;
    tier?: AiReplyTier | null;
    model?: string | null;
    routeSource?: AiRouteSource | null;
    escalated?: boolean;
  }
): Promise<void> {
  const detail = args.detail ? args.detail.slice(0, 500) : null;
  try {
    const [convRes, eventRes] = await Promise.all([
      db
        .from('conversations')
        .update({
          ai_last_outcome: args.outcome,
          ai_last_outcome_detail: detail,
          ai_last_outcome_at: new Date().toISOString(),
        })
        .eq('id', args.conversationId)
        .eq('account_id', args.accountId),
      db.from('ai_reply_events').insert({
        account_id: args.accountId,
        conversation_id: args.conversationId,
        outcome: args.outcome,
        detail,
        tier: args.tier ?? null,
        model: args.model ?? null,
        route_source: args.routeSource ?? null,
        escalated: args.escalated ?? false,
      }),
    ]);
    if (convRes.error || eventRes.error) {
      console.error('[ai auto-reply] outcome not recorded:', {
        conversationId: args.conversationId,
        outcome: args.outcome,
        conversation: convRes.error?.message,
        event: eventRes.error?.message,
      });
    }
  } catch (err) {
    console.error('[ai auto-reply] outcome not recorded:', err);
  }
}

/**
 * Record a question the retrieval gate rejected (migration 052), for
 * the knowledge-base review under Settings → AI Agents → Knowledge. Best-effort: a failed
 * insert is logged and never blocks the handoff.
 */
async function logKnowledgeGap(
  db: SupabaseClient,
  args: {
    accountId: string;
    conversationId: string;
    question: string;
    bestScore: number | null;
  }
): Promise<void> {
  try {
    const { error } = await db.from('ai_knowledge_gaps').insert({
      account_id: args.accountId,
      conversation_id: args.conversationId,
      // Masked: this row is read by admins and embedded later.
      question: redactForProvider(args.question).slice(0, 2000),
      best_score: args.bestScore,
    });
    if (error)
      console.error('[ai auto-reply] knowledge gap insert failed:', error);
  } catch (err) {
    console.error('[ai auto-reply] knowledge gap insert failed:', err);
  }
}
