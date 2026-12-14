import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  storedKeyProviderRefusal,
  validateAiCredentials,
} from '@/lib/ai/validate';
import {
  AI_PROVIDERS,
  AiError,
  isAiProvider,
  isEmbeddingsProvider,
  providerTakesKey,
} from '@/lib/ai/types';
import { embedTexts } from '@/lib/ai/embeddings';
import { storedEmbeddingsKeyRefusal } from '@/lib/ai/embeddings-provider';

/**
 * POST /api/ai/test  (admin+)
 *
 * "Test key" button: validate a candidate provider/model/key against
 * the provider WITHOUT saving. When `api_key` is omitted the stored
 * key is used, so an admin can re-test an existing config (e.g. after
 * changing the model), but only against the provider it was saved for. Returns `{ ok: true }` on success, 400 with the
 * provider's message on failure.
 */
export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');

    const limit = checkRateLimit(`ai-test:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'Invalid request body' },
        { status: 400 }
      );
    }

    if (body.kind === 'embeddings') return testEmbeddingsKey(body, accountId);

    const provider: unknown = body.provider;
    if (!isAiProvider(provider)) {
      return NextResponse.json(
        { error: `provider must be one of: ${AI_PROVIDERS.join(', ')}` },
        { status: 400 }
      );
    }
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      return NextResponse.json({ error: 'model is required' }, { status: 400 });
    }

    // Ollama (418) takes no key: the server's own settings reach it, and
    // no stored key is read for it.
    const takesKey = providerTakesKey(provider);
    const rawKey =
      takesKey && typeof body.api_key === 'string' ? body.api_key.trim() : '';
    let apiKeyPlain = rawKey;
    if (takesKey && !apiKeyPlain) {
      const { data: existing } = await supabaseAdmin()
        .from('ai_configs')
        .select('provider, api_key')
        .eq('account_id', accountId)
        .maybeSingle();
      if (!existing?.api_key) {
        return NextResponse.json(
          { error: 'Enter an API key to test.' },
          { status: 400 }
        );
      }
      // The stored key was entered for the stored provider and is never
      // sent to another one: testing a different provider needs its key.
      const refusal = storedKeyProviderRefusal(provider, existing.provider);
      if (refusal) {
        return NextResponse.json({ error: refusal }, { status: 400 });
      }
      try {
        apiKeyPlain = decrypt(existing.api_key);
      } catch {
        return NextResponse.json(
          {
            error: 'Stored API key could not be decrypted — re-enter your key.',
          },
          { status: 400 }
        );
      }
    }

    try {
      await validateAiCredentials({
        provider,
        model,
        apiKey: apiKeyPlain,
        systemPrompt: null,
        isActive: true,
        autoReplyEnabled: false,
        autoReplyCampaignOnly: false,
        autoReplyMaxPerConversation: 3,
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
      console.error('[ai/test] validation error:', err);
      return NextResponse.json(
        { error: 'Could not validate the API key.' },
        { status: 400 }
      );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * `kind: 'embeddings'`: test the embeddings key (395) with one tiny
 * embed. Without `embeddings_api_key` the stored key is used, and only
 * against the embeddings provider it was saved for.
 */
async function testEmbeddingsKey(
  body: Record<string, unknown>,
  accountId: string
) {
  const provider = body.embeddings_provider;
  if (!isEmbeddingsProvider(provider)) {
    return NextResponse.json(
      { error: 'embeddings_provider must be "openai" or "openrouter"' },
      { status: 400 }
    );
  }
  let apiKey =
    typeof body.embeddings_api_key === 'string'
      ? body.embeddings_api_key.trim()
      : '';
  if (!apiKey) {
    const { data: existing } = await supabaseAdmin()
      .from('ai_configs')
      .select('embeddings_api_key, embeddings_provider')
      .eq('account_id', accountId)
      .maybeSingle();
    if (!existing?.embeddings_api_key) {
      return NextResponse.json(
        { error: 'Enter an embeddings key to test.' },
        { status: 400 }
      );
    }
    const refusal = storedEmbeddingsKeyRefusal(
      provider,
      existing.embeddings_provider
    );
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
    try {
      apiKey = decrypt(existing.embeddings_api_key);
    } catch {
      return NextResponse.json(
        {
          error: 'Stored embeddings key could not be decrypted — re-enter it.',
        },
        { status: 400 }
      );
    }
  }
  try {
    await embedTexts({ provider, apiKey }, ['ping']);
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: `Embeddings key: ${err.adminMessage}`, code: err.code },
        { status: 400 }
      );
    }
    console.error('[ai/test] embeddings validation error:', err);
    return NextResponse.json(
      { error: 'Could not validate the embeddings key.' },
      { status: 400 }
    );
  }
  return NextResponse.json({ ok: true });
}
