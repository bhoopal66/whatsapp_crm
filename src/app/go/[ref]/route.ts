// ============================================================
// GET /go/[ref] — the chat of one case, for a link in a WhatsApp message
// (the To submit summaries). `ref` is the case number, short (26-482, with
// the workspace's mark after it in a message: 26-482-96ced2) or whole
// (SUB-26-00482), or the case id. Redirects to the case's WhatsApp
// group, the customer's chat or the case, whichever this person may open
// (lib/cases/chat-link.ts); to the case list when there is no such case
// for them. A signed-out person signs in first and comes back here
// (src/middleware.ts).
// ============================================================

import { redirect } from 'next/navigation';

import { getCurrentAccount } from '@/lib/auth/account';
import { caseChatPath } from '@/lib/cases/chat-link';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ ref: string }> }
) {
  const { ref } = await params;
  let path: string | null = null;
  try {
    const { supabase, accountId } = await getCurrentAccount();
    path = await caseChatPath(supabase, accountId, ref);
  } catch (err) {
    console.error('[go]', err instanceof Error ? err.name : 'error');
  }
  // Outside the try: redirect() works by throwing.
  redirect(path ?? '/cases');
}
