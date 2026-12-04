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
import { loadEmbeddingsKey } from '@/lib/ai/config';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { ingestDocument } from '@/lib/ai/knowledge';
import { ingestWarning } from '@/lib/ai/ingest-warning';

/**
 * GET /api/ai/knowledge
 *
 * List the account's knowledge-base documents (any member).
 */
export async function GET() {
  try {
    const { supabase, accountId } = assertSalesAccess(
      await getCurrentAccount()
    );
    const { data, error } = await supabase
      .from('ai_knowledge_documents')
      .select('id, title, updated_at, managed_by')
      .eq('account_id', accountId)
      .order('updated_at', { ascending: false });
    if (error) {
      console.error('[ai/knowledge GET] error:', error);
      return NextResponse.json(
        { error: 'Failed to load knowledge base' },
        { status: 500 }
      );
    }
    return NextResponse.json({ documents: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/ai/knowledge  (admin+)
 *
 * Create a document, then chunk + (optionally) embed it. If indexing
 * fails the document is still saved so the admin can retry via reindex.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = assertSalesAccess(
      await requireRole('admin')
    );
    const limit = checkRateLimit(`ai-kb:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    const content =
      typeof body?.content === 'string' ? body.content.trim() : '';
    if (!title || !content) {
      return NextResponse.json(
        { error: 'title and content are required' },
        { status: 400 }
      );
    }

    const { data: doc, error } = await supabase
      .from('ai_knowledge_documents')
      .insert({ account_id: accountId, created_by: userId, title, content })
      .select('id')
      .single();
    if (error || !doc) {
      console.error('[ai/knowledge POST] insert error:', error);
      return NextResponse.json(
        { error: 'Failed to save document' },
        { status: 500 }
      );
    }

    const {
      key: embeddingsApiKey,
      provider: embeddingsProvider,
      corrupt,
    } = await loadEmbeddingsKey(supabaseAdmin(), accountId);
    try {
      await ingestDocument(
        supabase,
        accountId,
        { embeddingsApiKey, embeddingsProvider },
        doc.id,
        content
      );
    } catch (err) {
      console.error('[ai/knowledge POST] ingest error:', err);
      return NextResponse.json(
        {
          success: true,
          id: doc.id,
          warning: ingestWarning('Saved', err),
        },
        { status: 200 }
      );
    }

    if (corrupt) {
      return NextResponse.json({
        success: true,
        id: doc.id,
        warning:
          'Saved with keyword search only — your embeddings key could not be decrypted (check ENCRYPTION_KEY, then re-enter the key).',
      });
    }
    return NextResponse.json({ success: true, id: doc.id });
  } catch (err) {
    return toErrorResponse(err);
  }
}
