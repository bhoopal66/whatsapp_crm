import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
  assertSalesAccess,
} from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { isStaleSave, staleSaveResponse } from '@/lib/settings/stale';
import { encrypt, decrypt } from '@/lib/whatsapp/encryption';
import {
  parseAiAgentV2Settings,
  storedKeyProviderRefusal,
  validateAiCredentials,
} from '@/lib/ai/validate';
import { embedTexts } from '@/lib/ai/embeddings';
import {
  AI_PROVIDERS,
  AiError,
  isAiProvider,
  isEmbeddingsProvider,
  providerTakesKey,
  type EmbeddingsProvider,
} from '@/lib/ai/types';
import { storedEmbeddingsKeyRefusal } from '@/lib/ai/embeddings-provider';
import { parseEscalationKeywords } from '@/lib/ai/escalation';
import { missingColumn } from '@/lib/ai/config';
import { isBankGuest } from '@/lib/auth/roles';
import { supabaseAdmin } from '@/lib/flows/admin-client';

/** Longest handoff message accepted — it is one WhatsApp bubble. */
const MAX_HANDOFF_MESSAGE_LENGTH = 1000;

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

/** The columns migration 439 adds; a database without it lacks all three. */
const PROOF_COLUMNS = [
  'reply_proof',
  'reply_proof_max_words',
  'reply_proof_max_questions',
] as const;
const PROOF_COLUMN_LIST = PROOF_COLUMNS.join(', ');

const CONFIG_COLUMNS_BEFORE_439 =
  'provider, model, system_prompt, is_active, auto_reply_enabled, auto_reply_campaign_only, auto_reply_max_per_conversation, handoff_agent_id, escalation_keywords, retrieval_min_score, strict_grounding, handoff_message, model_small, model_large, model_routing, pause_on_agent_reply, auto_resume_minutes, guardrail_retry, reply_on_all_numbers, answer_mode, approved_min_score, sensitive_data_reply, escalation_message, owner_draft_minutes, embeddings_provider, updated_at';
const GET_COLUMNS = (withProof: boolean) =>
  withProof
    ? CONFIG_COLUMNS_BEFORE_439.replace(
        'embeddings_provider,',
        `${PROOF_COLUMN_LIST}, embeddings_provider,`
      )
    : CONFIG_COLUMNS_BEFORE_439;

/** Without 439 the proof switch cannot be saved: say what is missing. */
const PROOF_NEEDS_439 =
  'The reply proof checklist needs database update 439 to be applied first. Apply it, then switch the checklist on.';

function withoutProofColumns<T extends Record<string, unknown>>(
  values: T
): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...values };
  for (const key of PROOF_COLUMNS) delete rest[key];
  return rest;
}

/**
 * GET /api/ai/config
 *
 * Any member may read the config so the inbox/settings can reflect
 * whether AI is set up. The encrypted key is NEVER returned — only a
 * `has_key` flag; the settings form shows a masked placeholder.
 */
export async function GET() {
  try {
    const { supabase, accountId } = assertSalesAccess(
      await getCurrentAccount()
    );

    const readConfig = (withProof: boolean) =>
      supabase
        .from('ai_configs')
        .select(GET_COLUMNS(withProof))
        .eq('account_id', accountId)
        .maybeSingle();
    // A database without migration 439 has no reply proof columns: read
    // again without them (the form shows the checklist off).
    let { data, error } = await readConfig(true);
    if (missingColumn(error, ['reply_proof'])) {
      ({ data, error } = await readConfig(false));
    }

    if (error) {
      console.error('[ai/config GET] fetch error:', error);
      return NextResponse.json(
        { error: 'Failed to load AI configuration' },
        { status: 500 }
      );
    }

    if (!data) return NextResponse.json({ configured: false });
    // A person's own session cannot read the key columns (329). The row was
    // theirs to see; the keys only become the has_* flags.
    const { data: keys, error: keysError } = await supabaseAdmin()
      .from('ai_configs')
      .select('api_key, embeddings_api_key')
      .eq('account_id', accountId)
      .maybeSingle();
    if (keysError) {
      console.error('[ai/config GET] key read error:', keysError);
      return NextResponse.json(
        { error: 'Failed to load AI configuration' },
        { status: 500 }
      );
    }
    return NextResponse.json({
      configured: true,
      has_key: !!keys?.api_key,
      has_embeddings_key: !!keys?.embeddings_api_key,
      ...(data as unknown as Record<string, unknown>),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/ai/config  (admin+)
 *
 * Upsert the account's AI config. Validates the key with the provider
 * before persisting (mirrors the WhatsApp config verifying with Meta
 * first), then stores the key AES-256-GCM-encrypted. When `api_key` is
 * omitted the existing stored key is reused (the form sends it only
 * when the user re-enters it).
 *
 * `expectedUpdatedAt` is the `updated_at` the form was loaded with (null:
 * no config yet). When the stored row is another one the save answers
 * 409 STALE. A body without it is not compared.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = assertSalesAccess(
      await requireRole('admin')
    );

    const limit = checkRateLimit(
      `ai-config:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return bad('Invalid request body');

    const provider: unknown = body.provider;
    if (!isAiProvider(provider)) {
      return bad(`provider must be one of: ${AI_PROVIDERS.join(', ')}`);
    }
    // Ollama (418) takes no key from the account: a key in the body is
    // ignored, and the row's key becomes an encrypted empty string, so a
    // key stored for another provider is dropped rather than kept beside
    // a provider it was not entered for.
    const takesKey = providerTakesKey(provider);
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) return bad('model is required');

    const systemPrompt =
      typeof body.system_prompt === 'string' && body.system_prompt.trim()
        ? body.system_prompt.trim()
        : null;
    const isActive = body.is_active === true;
    const autoReplyEnabled = body.auto_reply_enabled === true;
    const autoReplyCampaignOnly = body.auto_reply_campaign_only === true;

    let maxPer = Number(body.auto_reply_max_per_conversation);
    if (!Number.isFinite(maxPer)) maxPer = 3;
    maxPer = Math.min(20, Math.max(1, Math.floor(maxPer)));

    // Gates (migration 052). Each is optional in the payload; absent →
    // left unchanged on update so a partial save can't wipe a list.
    const gates: Record<string, unknown> = {};
    if ('escalation_keywords' in body) {
      const raw = body.escalation_keywords;
      if (raw !== null && typeof raw !== 'string' && !Array.isArray(raw)) {
        return bad(
          'escalation_keywords must be a string or an array of strings'
        );
      }
      gates.escalation_keywords =
        raw === null ? [] : parseEscalationKeywords(raw);
    }
    if ('retrieval_min_score' in body) {
      const raw = body.retrieval_min_score;
      if (raw === null || raw === '') {
        gates.retrieval_min_score = null;
      } else {
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 1) {
          return bad(
            'retrieval_min_score must be between 0 and 1, or null to turn the gate off'
          );
        }
        gates.retrieval_min_score = Math.round(n * 100) / 100;
      }
    }
    if ('strict_grounding' in body) {
      gates.strict_grounding = body.strict_grounding === true;
    }
    if ('handoff_message' in body) {
      const raw = body.handoff_message;
      if (raw !== null && typeof raw !== 'string') {
        return bad('handoff_message must be a string or null');
      }
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (trimmed.length > MAX_HANDOFF_MESSAGE_LENGTH) {
        return bad(
          `handoff_message must be at most ${MAX_HANDOFF_MESSAGE_LENGTH} characters`
        );
      }
      gates.handoff_message = trimmed || null;
    }

    // AI agent v2 (migration 077): tiers, the pause, the guardrail
    // retry — and 079's every-number switch. Absent → left unchanged on
    // update, like the gates.
    const v2 = parseAiAgentV2Settings(body as Record<string, unknown>);
    if (!v2.ok) return bad(v2.error);

    // Handoff routing target for auto-reply. A non-empty string must be a
    // member of this account (else the conversation would be assigned to a
    // stranger); an empty string / null means "leave unassigned" (the
    // shared queue). Absent → left unchanged on update below.
    const rawHandoff =
      typeof body.handoff_agent_id === 'string'
        ? body.handoff_agent_id.trim()
        : '';
    const handoffProvided = 'handoff_agent_id' in body;
    let handoffAgentId: string | null = null;
    if (rawHandoff) {
      // The hand-off person must be staff. Checked on the row, not in the
      // query: a database without migration 082 rejects the `bank_guest`
      // literal.
      const { data: member } = await supabase
        .from('profiles')
        .select('user_id, account_role')
        .eq('account_id', accountId)
        .eq('user_id', rawHandoff)
        .maybeSingle();
      if (!member || isBankGuest(member.account_role)) {
        return bad('handoff_agent_id must be a member of this account');
      }
      handoffAgentId = rawHandoff;
    }

    const rawKey =
      takesKey && typeof body.api_key === 'string' ? body.api_key.trim() : '';

    // Embeddings key (optional, for semantic KB search): a non-empty
    // string sets/replaces it; an explicit null clears it; absent leaves
    // it unchanged. The form only sends it when the admin edits it.
    const rawEmbeddingsKey =
      typeof body.embeddings_api_key === 'string'
        ? body.embeddings_api_key.trim()
        : '';
    const clearEmbeddingsKey = body.embeddings_api_key === null;
    // Whose embeddings key it is (395). Absent leaves it unchanged.
    const embeddingsProviderSent = 'embeddings_provider' in body;
    if (
      embeddingsProviderSent &&
      !isEmbeddingsProvider(body.embeddings_provider)
    ) {
      return bad('embeddings_provider must be "openai" or "openrouter"');
    }

    // Reuse the stored key when the form didn't send a fresh one.
    const { data: existing, error: existingError } = await supabaseAdmin()
      .from('ai_configs')
      .select(
        'id, provider, model, api_key, embeddings_api_key, embeddings_provider, updated_at'
      )
      .eq('account_id', accountId)
      .maybeSingle();
    if (existingError) {
      console.error('[ai/config POST] read error:', existingError);
      return NextResponse.json(
        { error: 'Failed to save AI configuration' },
        { status: 500 }
      );
    }
    if (isStaleSave(body.expectedUpdatedAt, existing?.updated_at ?? null)) {
      return staleSaveResponse();
    }

    // A switch of provider needs that provider's key: the stored one was
    // entered for the stored provider and is never sent anywhere else.
    if (takesKey && !rawKey && existing?.api_key) {
      const refusal = storedKeyProviderRefusal(provider, existing.provider);
      if (refusal) return bad(refusal);
    }
    // The same rule for the embeddings key: it stays with the provider it
    // was entered for, so a switch brings the new provider's key (or
    // removes the stored one).
    const embeddingsProvider: EmbeddingsProvider = embeddingsProviderSent
      ? (body.embeddings_provider as EmbeddingsProvider)
      : isEmbeddingsProvider(existing?.embeddings_provider)
        ? existing.embeddings_provider
        : 'openai';
    if (
      !rawEmbeddingsKey &&
      !clearEmbeddingsKey &&
      existing?.embeddings_api_key
    ) {
      const refusal = storedEmbeddingsKeyRefusal(
        embeddingsProvider,
        existing.embeddings_provider
      );
      if (refusal) return bad(refusal);
    }

    let apiKeyPlain: string;
    if (!takesKey) {
      apiKeyPlain = '';
    } else if (rawKey) {
      apiKeyPlain = rawKey;
    } else if (existing?.api_key) {
      try {
        apiKeyPlain = decrypt(existing.api_key);
      } catch {
        return bad(
          'Stored API key could not be decrypted — re-enter your key.'
        );
      }
    } else {
      return bad('api_key is required');
    }

    // Only spend a provider round-trip when the credentials that affect
    // reachability actually changed. A save that just flips a toggle or
    // edits the system prompt on an existing, already-validated config
    // skips the call — no wasted token/latency on the account's key.
    const credentialsChanged =
      !existing ||
      rawKey !== '' ||
      provider !== existing.provider ||
      model !== existing.model;

    if (credentialsChanged) {
      try {
        await validateAiCredentials({
          provider,
          model,
          apiKey: apiKeyPlain,
          systemPrompt,
          isActive,
          autoReplyEnabled,
          autoReplyCampaignOnly,
          autoReplyMaxPerConversation: maxPer,
          handoffAgentId: null,
          embeddingsApiKey: null,
          escalationKeywords: [],
          retrievalMinScore: null,
          strictGrounding: false,
          handoffMessage: null,
          modelSmall: null,
          modelLarge: null,
          modelRouting: false,
          pauseOnAgentReply: true,
          autoResumeMinutes: null,
          guardrailRetry: true,
          replyOnAllNumbers: false,
          answerMode: 'generate',
          approvedMinScore: 0.8,
          sensitiveDataReply: null,
          ownerDraftMinutes: null,
        });
      } catch (err) {
        if (err instanceof AiError) {
          return NextResponse.json(
            { error: err.adminMessage, code: err.code },
            { status: 400 }
          );
        }
        console.error('[ai/config POST] validation error:', err);
        return bad('Could not validate the API key with the provider.');
      }
    }

    // Validate a new embeddings key before storing (a cheap 1-input
    // embed), same "verify before save" discipline as the chat key.
    if (rawEmbeddingsKey) {
      try {
        await embedTexts(
          { provider: embeddingsProvider, apiKey: rawEmbeddingsKey },
          ['ping']
        );
      } catch (err) {
        if (err instanceof AiError) {
          return NextResponse.json(
            { error: `Embeddings key: ${err.adminMessage}`, code: err.code },
            { status: 400 }
          );
        }
        console.error('[ai/config POST] embeddings validation error:', err);
        return bad('Could not validate the embeddings key.');
      }
    }

    const encryptedKey = !takesKey
      ? encrypt('')
      : rawKey
        ? encrypt(rawKey)
        : null;
    const shared: Record<string, unknown> = {
      provider,
      model,
      system_prompt: systemPrompt,
      is_active: isActive,
      auto_reply_enabled: autoReplyEnabled,
      auto_reply_campaign_only: autoReplyCampaignOnly,
      auto_reply_max_per_conversation: maxPer,
      ...gates,
      ...v2.values,
    };
    // Only touch the handoff target when the form actually sent the field,
    // so a partial save (e.g. flipping a toggle) doesn't wipe it.
    if (handoffProvided) shared.handoff_agent_id = handoffAgentId;
    if (rawEmbeddingsKey) {
      shared.embeddings_api_key = encrypt(rawEmbeddingsKey);
    } else if (clearEmbeddingsKey) {
      shared.embeddings_api_key = null;
    }
    if (embeddingsProviderSent || rawEmbeddingsKey) {
      shared.embeddings_provider = embeddingsProvider;
    }
    // A provider written without a new embeddings key was checked against
    // the stored key read above: hold the write to that version, or a save
    // racing another could pair this provider with the other's key.
    const holdEmbeddings =
      shared.embeddings_provider !== undefined && !rawEmbeddingsKey;

    let savedAt: string | undefined;
    if (existing) {
      const runUpdate = (values: Record<string, unknown>) => {
        let update = supabaseAdmin()
          .from('ai_configs')
          .update(encryptedKey ? { ...values, api_key: encryptedKey } : values)
          .eq('account_id', accountId);
        // The key checks above take seconds: hold the version to the write.
        // Without a new key the write keeps the stored one, which was checked
        // against the provider read above: hold it then too, or a save racing
        // another could pair this provider with a key entered for another.
        if (
          body.expectedUpdatedAt !== undefined ||
          !encryptedKey ||
          holdEmbeddings
        ) {
          update = update.eq('updated_at', existing.updated_at);
        }
        return update.select('updated_at');
      };
      let { data: written, error: upErr } = await runUpdate(shared);
      // Before migration 439 the proof columns are not there: save the rest.
      if (missingColumn(upErr, ['reply_proof'])) {
        if (body.reply_proof === true) return bad(PROOF_NEEDS_439);
        ({ data: written, error: upErr } = await runUpdate(
          withoutProofColumns(shared)
        ));
      }
      if (upErr) {
        console.error('[ai/config POST] update error:', upErr);
        return NextResponse.json(
          { error: 'Failed to save AI configuration' },
          { status: 500 }
        );
      }
      if (!written?.length) return staleSaveResponse();
      savedAt = written[0].updated_at;
    } else {
      const runInsert = (values: Record<string, unknown>) =>
        supabaseAdmin()
          .from('ai_configs')
          .insert({
            account_id: accountId,
            created_by: userId,
            // Non-null: a new row needs rawKey, or is Ollama's empty key.
            api_key: encryptedKey,
            ...values,
          })
          .select('updated_at');
      let { data: inserted, error: insErr } = await runInsert(shared);
      if (missingColumn(insErr, ['reply_proof'])) {
        if (body.reply_proof === true) return bad(PROOF_NEEDS_439);
        ({ data: inserted, error: insErr } = await runInsert(
          withoutProofColumns(shared)
        ));
      }
      if (insErr) {
        console.error('[ai/config POST] insert error:', insErr);
        return NextResponse.json(
          { error: 'Failed to save AI configuration' },
          { status: 500 }
        );
      }
      savedAt = inserted?.[0]?.updated_at;
    }

    return NextResponse.json({ success: true, updated_at: savedAt });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * DELETE /api/ai/config  (admin+)
 *
 * Removes the account's AI config (turns everything off and forgets the
 * key). Also used to recover from a corrupted encrypted key.
 */
export async function DELETE() {
  try {
    const { accountId } = assertSalesAccess(await requireRole('admin'));
    const { error } = await supabaseAdmin()
      .from('ai_configs')
      .delete()
      .eq('account_id', accountId);
    if (error) {
      console.error('[ai/config DELETE] error:', error);
      return NextResponse.json(
        { error: 'Failed to delete AI configuration' },
        { status: 500 }
      );
    }
    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
