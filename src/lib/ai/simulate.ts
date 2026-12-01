import type { SupabaseClient } from '@supabase/supabase-js';
import { retrieveKnowledgeScored } from './knowledge';
import { generateReply } from './generate';
import { buildSystemPrompt } from './defaults';
import { latestUserMessage } from './query';
import { matchEscalationKeyword } from './escalation';
import { retrievalGateFailure } from './auto-reply';
import type { AiConfig, AiUsage, ChatMessage } from './types';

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
}

export type SimulatedReply =
  | {
      kind: 'gate';
      reply: string;
      handoff: true;
      handoffReason: 'keyword' | 'no_knowledge';
      detail: string;
    }
  | {
      kind: 'model';
      reply: string;
      handoff: boolean;
      handoffReason: 'model' | null;
      usage: AiUsage | null;
      excerpts: number;
    };

/**
 * The auto-reply bot's answer to a transcript, without WhatsApp: the
 * escalation-keyword gate, knowledge retrieval, the retrieval threshold,
 * the `auto_reply` system prompt and the configured provider, in that
 * order. A gate hand-over, and a model hand-over without a closing line,
 * comes back as the configured handoff message (or empty). Nothing is logged here; usage logging and error mapping
 * belong to the caller, and errors from the model call propagate.
 *
 * Not simulated: the TypeSafe decision layer (migration 063).
 */
export async function simulateBotReply(
  args: SimulateArgs
): Promise<SimulatedReply> {
  const { db, accountId, config, messages, purpose, notes } = args;
  const question = latestUserMessage(messages);

  // Gate 1: escalation keywords.
  const keyword = matchEscalationKeyword(question, config.escalationKeywords);
  if (keyword) {
    return {
      kind: 'gate',
      reply: config.handoffMessage ?? '',
      handoff: true,
      handoffReason: 'keyword',
      detail: keyword,
    };
  }

  const retrieval = await retrieveKnowledgeScored(
    db,
    accountId,
    config,
    question
  );

  // Gate 2: retrieval threshold.
  const gap = retrievalGateFailure(
    retrieval,
    config.retrievalMinScore,
    question
  );
  if (gap) {
    return {
      kind: 'gate',
      reply: config.handoffMessage ?? '',
      handoff: true,
      handoffReason: 'no_knowledge',
      detail: gap.detail,
    };
  }

  const systemPrompt = buildSystemPrompt({
    userPrompt: config.systemPrompt,
    mode: 'auto_reply',
    knowledge: retrieval.excerpts,
    strictGrounding: config.strictGrounding,
    notes,
  });

  const { text, handoff, usage } = await generateReply({
    config,
    systemPrompt,
    messages,
    purpose,
  });

  return {
    kind: 'model',
    // A hand-over with no closing line of its own sends the configured
    // handoff message, as auto-reply does (or nothing).
    reply: text || (handoff ? (config.handoffMessage ?? '') : ''),
    handoff,
    handoffReason: handoff ? 'model' : null,
    usage,
    excerpts: retrieval.excerpts.length,
  };
}
