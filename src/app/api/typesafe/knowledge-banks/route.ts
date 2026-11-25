import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import type { KnowledgeBanksResponse } from '@/lib/typesafe/admin-types';
import {
  KNOWLEDGE_BANKS_CHUNK_CHARS,
  KNOWLEDGE_BANKS_CHUNK_LIMIT,
  KNOWLEDGE_BANKS_PAGE,
  KNOWLEDGE_BANKS_TOTAL_CHARS,
  knowledgeBankMentions,
  type KnowledgeChunk,
} from '@/lib/typesafe/knowledge-banks';

/**
 * GET /api/typesafe/knowledge-banks (admin+) → KnowledgeBanksResponse
 *
 * The catalogue banks the account's knowledge base mentions, counted in
 * documents, so Settings → AI Agents → Safety checks → Partner banks can offer
 * the ones the business evidently works with. Bounded: the newest
 * KNOWLEDGE_BANKS_CHUNK_LIMIT chunks, read in pages until
 * KNOWLEDGE_BANKS_TOTAL_CHARS are in hand.
 */
export async function GET() {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `ts-knowledge-banks:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);
    const chunks: KnowledgeChunk[] = [];
    let chars = 0;
    for (
      let at = 0;
      at < KNOWLEDGE_BANKS_CHUNK_LIMIT && chars < KNOWLEDGE_BANKS_TOTAL_CHARS;
      at += KNOWLEDGE_BANKS_PAGE
    ) {
      const { data, error } = await supabase
        .from('ai_knowledge_chunks')
        .select('document_id, content')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(at, at + KNOWLEDGE_BANKS_PAGE - 1);
      if (error) {
        console.error('[typesafe/knowledge-banks GET] fetch error:', error);
        return NextResponse.json(
          { error: 'Failed to read the knowledge base' },
          { status: 500 }
        );
      }
      const rows = (data ?? []) as KnowledgeChunk[];
      for (const r of rows) {
        const content = (r.content ?? '').slice(0, KNOWLEDGE_BANKS_CHUNK_CHARS);
        chars += content.length;
        chunks.push({ document_id: r.document_id, content });
      }
      if (rows.length < KNOWLEDGE_BANKS_PAGE) break;
    }
    const body: KnowledgeBanksResponse = {
      banks: knowledgeBankMentions(chunks),
    };
    return NextResponse.json(body);
  } catch (err) {
    return toErrorResponse(err);
  }
}
