// ============================================================
// /api/contacts/[id]/wa-history/export — the customer's imported
// WhatsApp history as a download (owner/admin), through the CALLER's
// RLS client.
//
// GET ?format=json (default) → one JSON document, streamed:
//   { contact_id, exported_at, imports: [...], messages: [...] }
//   with every column of both tables, `raw` included (lossless).
// GET ?format=csv → the messages, every column but `raw`, through
//   lib/csv/build.ts (quoted, formula-neutralised). Times stay ISO.
// Messages are read a page at a time, oldest first, keyset on
// (sent_at, id), so memory stays flat however long the history.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { buildCsv, csvCell, csvFileName, type CsvCell } from '@/lib/csv/build';
import { isUuid } from '@/lib/memory/contact-http';
import {
  cursorOf,
  keysetCondition,
  loadVisibleContact,
  MESSAGE_CSV_COLUMNS,
  parseCursor,
  refuse,
} from '@/lib/wa-history/http';

type Params = { params: Promise<{ id: string }> };

/** Rows per read: `raw` can be large, so a modest page. */
export const EXPORT_PAGE_ROWS = 500;

type Row = Record<string, unknown> & { id: string; sent_at: string };

/** Every message of the contact, oldest first, a page at a time. */
async function* messagePages(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  columns: string
): AsyncGenerator<Row[]> {
  let after: string | null = null;
  for (;;) {
    let query = db
      .from('wa_history_messages')
      .select(columns)
      .eq('account_id', accountId)
      .eq('contact_id', contactId);
    if (after) {
      const cursor = parseCursor(after);
      if (!cursor?.id) throw new Error('wa-history export: bad cursor');
      query = query.or(keysetCondition({ at: cursor.at, id: cursor.id }, 'gt'));
    }
    const { data, error } = await query
      .order('sent_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(EXPORT_PAGE_ROWS);
    if (error) throw new Error(`wa_history_messages read: ${error.code}`);
    const rows = (data ?? []) as unknown as Row[];
    if (rows.length > 0) yield rows;
    if (rows.length < EXPORT_PAGE_ROWS) return;
    after = cursorOf(rows[rows.length - 1]);
  }
}

/** A streamed body from an async source of text chunks. */
function streamOf(chunks: AsyncGenerator<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      } catch (err) {
        // Mid-stream: the status is already sent, so the download breaks
        // off (an incomplete document) rather than ending as if complete.
        console.error('[wa-history] export stream failed:', err);
        controller.error(new Error('export_failed'));
      }
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}

function download(
  body: ReadableStream<Uint8Array>,
  contentType: string,
  fileName: string
): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return refuse('invalid_request', 400);
    const format = new URL(request.url).searchParams.get('format') ?? 'json';
    if (format !== 'json' && format !== 'csv')
      return refuse('invalid_format', 400);
    if (!(await loadVisibleContact(ctx, id))) return refuse('not_found', 404);

    const { supabase, accountId } = ctx;
    const stem = `whatsapp-history-${id}`;

    if (format === 'csv') {
      const header = buildCsv(MESSAGE_CSV_COLUMNS, []);
      const columns = MESSAGE_CSV_COLUMNS.join(', ');
      async function* csv(): AsyncGenerator<string> {
        yield header;
        for await (const rows of messagePages(
          supabase,
          accountId,
          id,
          columns
        )) {
          yield (
            rows
              .map((row) =>
                MESSAGE_CSV_COLUMNS.map((c) => csvCell(cellOf(row[c]))).join(
                  ','
                )
              )
              .join('\r\n') + '\r\n'
          );
        }
      }
      return download(
        streamOf(csv()),
        'text/csv; charset=utf-8',
        csvFileName(stem)
      );
    }

    // Read before the first byte: a failure here is still a clean 500.
    const { data: imports, error } = await supabase
      .from('wa_history_imports')
      .select('*')
      .eq('account_id', accountId)
      .eq('contact_id', id)
      .order('created_at', { ascending: true });
    if (error) throw new Error(`wa_history_imports read: ${error.code}`);

    async function* json(): AsyncGenerator<string> {
      yield `{"contact_id":${JSON.stringify(id)},"exported_at":${JSON.stringify(
        new Date().toISOString()
      )},"imports":${JSON.stringify(imports ?? [])},"messages":[`;
      let first = true;
      for await (const rows of messagePages(supabase, accountId, id, '*')) {
        const text = rows.map((r) => JSON.stringify(r)).join(',');
        yield first ? text : `,${text}`;
        first = false;
      }
      yield ']}';
    }
    return download(
      streamOf(json()),
      'application/json; charset=utf-8',
      csvFileName(stem).replace(/\.csv$/, '.json')
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** A column as a CSV cell: jsonb (reactions) as its JSON text. */
function cellOf(value: unknown): CsvCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return JSON.stringify(value);
  return value as CsvCell;
}
