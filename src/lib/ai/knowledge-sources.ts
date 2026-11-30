/**
 * Which knowledge-base documents an AI draft was grounded in, for the
 * "Based on" line under it (the HeiGin comparison's "answers from your
 * documents, with citations").
 *
 * The retrieval already returns each passage's chunk id; a chunk
 * belongs to one titled document (030). The lookup runs on the caller's
 * client, so a document they could not read is never named. Best-effort:
 * any failure answers no sources rather than failing the draft.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { RetrievedChunk } from './knowledge';

export interface KnowledgeSource {
  documentId: string;
  title: string;
}

/** At most this many documents are named under a draft. */
export const KNOWLEDGE_SOURCES_MAX = 3;
const TITLE_MAX = 120;

interface ChunkRow {
  id: string;
  document_id: string;
  ai_knowledge_documents: { title: unknown } | { title: unknown }[] | null;
}

/**
 * The documents behind `passages`, best passage first, each once. Pure
 * over the rows, so the order and dedupe are tested.
 */
export function sourcesFromRows(
  passages: readonly Pick<RetrievedChunk, 'id'>[],
  rows: readonly ChunkRow[]
): KnowledgeSource[] {
  const byChunk = new Map(rows.map((r) => [r.id, r]));
  const out: KnowledgeSource[] = [];
  const seen = new Set<string>();
  for (const p of passages) {
    const row = byChunk.get(p.id);
    if (!row || seen.has(row.document_id)) continue;
    const doc = Array.isArray(row.ai_knowledge_documents)
      ? row.ai_knowledge_documents[0]
      : row.ai_knowledge_documents;
    const title = typeof doc?.title === 'string' ? doc.title.trim() : '';
    if (!title) continue;
    seen.add(row.document_id);
    out.push({
      documentId: row.document_id,
      title:
        title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title,
    });
    if (out.length >= KNOWLEDGE_SOURCES_MAX) break;
  }
  return out;
}

export async function knowledgeSources(
  db: SupabaseClient,
  accountId: string,
  passages: readonly Pick<RetrievedChunk, 'id'>[]
): Promise<KnowledgeSource[]> {
  if (passages.length === 0) return [];
  try {
    const { data, error } = await db
      .from('ai_knowledge_chunks')
      .select('id, document_id, ai_knowledge_documents(title)')
      .eq('account_id', accountId)
      .in(
        'id',
        passages.map((p) => p.id)
      );
    if (error || !data) return [];
    return sourcesFromRows(passages, data as unknown as ChunkRow[]);
  } catch {
    return [];
  }
}
