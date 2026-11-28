import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { mediaLinkRefusal } from '@/lib/media/media-link-refusal';
import {
  assertSalesAccess,
  ForbiddenError,
  requireRole,
  toErrorResponse,
  UnauthorizedError,
} from '@/lib/auth/account';
import {
  validateTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators';
import type { TemplateMetaAnswer } from '@/lib/whatsapp/template-save-outcome';
import { AuthUnavailableError } from '@/lib/auth/auth-unavailable';
import { WorkspaceChangedError } from '@/lib/auth/workspace-changed';

/**
 * Per-template lifecycle endpoint.
 *
 * PATCH  — edit a template. Takes effect on the next send.
 * DELETE — remove the template.
 *
 * ─── What changed with Whapi ──────────────────────────────────────
 *
 * Under Meta these were two-phase operations against a remote
 * registry: an edit replaced the template's components on the
 * WhatsApp Business Account and reset it to PENDING for another
 * review, and a delete had to remove the remote HSM before dropping
 * the local row — with a data-drift failure mode in between where the
 * remote call succeeded and the local write didn't.
 *
 * A Whapi channel has no template registry. A template is a local row
 * that `sendTemplateMessage` renders at send time, so both operations
 * are now single, ordinary database writes: no remote call, no
 * PENDING limbo, no drift to recover from, and an edit is live
 * immediately.
 *
 * A row kept only here stays APPROVED throughout (see the /submit
 * route for why that value). A status that is Meta's verdict is never
 * written by an edit: nothing was sent to Meta, so nothing changed it.
 */

// uuid v4 plus the looser shape Postgres gen_random_uuid emits. We
// don't need exhaustive RFC parsing — just enough to reject
// "../etc/passwd"-style payloads before they hit Supabase.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Statuses a row only ever gets here; the rest are Meta's to change. */
const LOCAL_STATUSES: ReadonlySet<string> = new Set(['DRAFT', 'APPROVED']);

/**
 * A template synced from Meta is Meta's text: writing ours here would
 * show (and preview) words Meta never approved, as APPROVED, while
 * customers still receive Meta's. The next Sync brings an edit back.
 */
function metaTemplateRefusal() {
  return NextResponse.json(
    {
      error:
        'This template belongs to Meta. Edit it in Meta Business Manager, then Sync.',
      code: 'META_TEMPLATE',
    },
    { status: 409 }
  );
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json(
        { error: 'Invalid template id.' },
        { status: 400 }
      );
    }

    // The row is the server's to write (336), so the role is asked here,
    // not left to RLS.
    const { supabase, accountId } = assertSalesAccess(
      await requireRole('admin')
    );

    let payload: TemplatePayload;
    try {
      payload = (await request.json()) as TemplatePayload;
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON body.' },
        { status: 400 }
      );
    }

    // RLS handles ownership, but confirming the row exists in THIS
    // account turns a silent no-op update into an honest 404.
    const { data: existing, error: lookupErr } = await supabase
      .from('message_templates')
      .select('id, meta_template_id, status')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (lookupErr || !existing) {
      return NextResponse.json(
        { error: 'Template not found.' },
        { status: 404 }
      );
    }

    if (existing.meta_template_id) return metaTemplateRefusal();

    try {
      validateTemplatePayload(payload);
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : 'Validation failed.' },
        { status: 400 }
      );
    }

    const linkRefusal = payload.header_media_url
      ? mediaLinkRefusal(payload.header_media_url, accountId)
      : null;
    if (linkRefusal) {
      return NextResponse.json(
        { error: `header_media_url ${linkRefusal}` },
        { status: 400 }
      );
    }

    // Same guard as /submit: a media header with no URL would fail on
    // every send, so reject it while the author can still fix it.
    if (
      payload.header_type &&
      payload.header_type !== 'text' &&
      !payload.header_media_url &&
      !payload.header_content
    ) {
      return NextResponse.json(
        {
          error: `A ${payload.header_type} header needs a media URL. Upload the file or paste a public link.`,
        },
        { status: 400 }
      );
    }

    const { data: row, error: updErr } = await supabaseAdmin()
      .from('message_templates')
      .update({
        category: payload.category,
        header_type: payload.header_type ?? null,
        header_content: payload.header_content ?? null,
        header_media_url: payload.header_media_url ?? null,
        body_text: payload.body_text,
        footer_text: payload.footer_text ?? null,
        buttons: payload.buttons ?? null,
        sample_values: payload.sample_values ?? null,
        // Edits are live immediately — there is nothing to review. A
        // verdict of Meta's on an old row stays, with its reason, and so
        // does a refused submission: nothing was sent, so Meta still does
        // not know this template.
        ...(LOCAL_STATUSES.has(existing.status ?? 'DRAFT')
          ? { status: 'APPROVED', rejection_reason: null }
          : {}),
        last_submitted_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('account_id', accountId)
      // Asked again as it is written: a submission or a Sync may have
      // made the row Meta's since it was read.
      .is('meta_template_id', null)
      .select()
      .maybeSingle();

    if (updErr) {
      console.error('Error saving template edit:', updErr);
      return NextResponse.json(
        { error: 'Failed to save template.' },
        { status: 500 }
      );
    }

    if (!row) return metaTemplateRefusal();

    // The screen says what became of it at Meta: nothing, by an edit.
    const meta: TemplateMetaAnswer = { submitted: false, reason: 'edit' };
    return NextResponse.json({ success: true, template: row, meta });
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError ||
      error instanceof WorkspaceChangedError ||
      error instanceof AuthUnavailableError
    ) {
      return toErrorResponse(error);
    }
    console.error('Error editing template:', error);
    return NextResponse.json(
      {
        // The detail is logged above; raw database text never
        // reaches the browser.
        error: 'Failed to edit template.',
      },
      { status: 500 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json(
        { error: 'Invalid template id.' },
        { status: 400 }
      );
    }

    // The row is the server's to write (336), so the role is asked here,
    // not left to RLS.
    const { supabase, accountId } = assertSalesAccess(
      await requireRole('admin')
    );

    const { data: existing, error: lookupErr } = await supabase
      .from('message_templates')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (lookupErr || !existing) {
      return NextResponse.json(
        { error: 'Template not found.' },
        { status: 404 }
      );
    }

    const { data: deleted, error: delErr } = await supabaseAdmin()
      .from('message_templates')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
      .select('id');

    if (delErr) {
      // The detail goes to the log; raw database text never reaches the
      // browser.
      console.error('Error deleting template:', delErr);
      return NextResponse.json(
        { error: 'Failed to delete template.' },
        { status: 500 }
      );
    }
    // Removed by someone else between the read and the delete: nothing
    // was deleted here, so it is not a success.
    if (!deleted || deleted.length === 0) {
      return NextResponse.json(
        { error: 'Template not found.' },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError ||
      error instanceof WorkspaceChangedError ||
      error instanceof AuthUnavailableError
    ) {
      return toErrorResponse(error);
    }
    console.error('Error deleting template:', error);
    return NextResponse.json(
      {
        // The detail is logged above; raw database text never
        // reaches the browser.
        error: 'Failed to delete template.',
      },
      { status: 500 }
    );
  }
}
