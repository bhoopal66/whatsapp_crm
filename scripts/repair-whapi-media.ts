/**
 * Fetch again the inbound Whapi attachments that are still without a file.
 *
 * The app asks again by itself for a day after a message arrives
 * (`src/lib/whatsapp/inbound-media-retry.ts`, automations cron). This is
 * the by-hand tool for older ones, and for looking: it runs the same code.
 *
 *   npx tsx --env-file=/home/ubuntu/wacrm/.env.local \
 *     scripts/repair-whapi-media.ts (--phone <last digits> | --all) [--hours 24] [--apply]
 *
 *   (default)  dry run: ask Whapi for each such message again and print
 *              what it has now. Writes nothing.
 *   --apply    store each file the way a live inbound does, point its
 *              message at it (only while the message still has no file)
 *              and file it in the customer's documents.
 *
 * `--phone` takes the last digits of one customer's number (6 or more)
 * and prints that customer's file names, as the gateway gives them.
 * `--all` looks at every customer and prints row ids and kinds only.
 * `--hours` is how far back to look (default 24, the day the app covers
 * by itself; at most 720: Whapi keeps a file for about 30 days). One run
 * takes the oldest 200 such messages.
 *
 * A file Whapi does not hold cannot be fetched by anyone ("still has no
 * file"). It can still turn up (2026-12-07: half an hour late); if it
 * does not, the customer has to send it again.
 *
 * Printed: our row ids, kinds, sizes, and with `--phone` the file names.
 * Never a token, a link or message text: a row's own text is not read,
 * because for a photo, a video or a voice note it is the caption.
 */
try {
  process.loadEnvFile('.env.local');
} catch {
  // No file: the environment already carries the settings.
}

const USAGE =
  'usage: npx tsx scripts/repair-whapi-media.ts (--phone <last digits, 6 or more> | --all) [--hours <1-720>] [--apply]';

/** Messages one run takes, oldest first. */
const MOST = 200;

async function main() {
  const args = process.argv.slice(2);
  const valueOf = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const phone = (valueOf('--phone') ?? '').replace(/\D/g, '');
  const all = args.includes('--all');
  const hours = Number(valueOf('--hours') ?? 24);
  const apply = args.includes('--apply');
  if (
    args.includes('--help') ||
    all === phone.length > 0 ||
    (!all && phone.length < 6) ||
    !Number.isFinite(hours) ||
    hours < 1 ||
    hours > 720
  ) {
    console.log(USAGE);
    process.exit(args.includes('--help') ? 0 : 2);
  }

  // Imported after loadEnv: encryption.ts reads ENCRYPTION_KEY at load.
  const { createClient } = await import('@supabase/supabase-js');
  const { MISSING_MEDIA_COLUMNS, retryInboundMedia, retryReportLine } =
    await import('../src/lib/whatsapp/inbound-media-retry');
  type Row = Parameters<typeof retryInboundMedia>[1][number];

  const url =
    process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase URL and service key required');
  const db = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Whose messages: one customer's chats, or everyone's.
  let conversationIds: string[] | null = null;
  if (!all) {
    const { data: contacts, error: contactErr } = await db
      .from('contacts')
      .select('id')
      .like('phone_normalized', `%${phone}`);
    if (contactErr) throw new Error(`contacts: ${contactErr.message}`);
    const contactIds = (contacts ?? []).map((c) => c.id as string);
    if (contactIds.length === 0) {
      console.log('no customer with a number ending in those digits');
      return;
    }
    if (contactIds.length > 5) {
      console.log(
        `${contactIds.length} customers end in those digits: give more of the number`
      );
      process.exit(2);
    }
    const { data: convs, error: convErr } = await db
      .from('conversations')
      .select('id')
      .in('contact_id', contactIds);
    if (convErr) throw new Error(`conversations: ${convErr.message}`);
    conversationIds = (convs ?? []).map((c) => c.id as string);
    if (conversationIds.length === 0) {
      console.log('that customer has no chat');
      return;
    }
  }

  // The same rows the app's own retry looks for, over a longer time.
  let query = db
    .from('messages')
    .select(MISSING_MEDIA_COLUMNS)
    .eq('sender_type', 'customer')
    .eq('provider', 'whapi')
    .in('content_type', ['image', 'video', 'audio', 'document'])
    .is('media_url', null)
    .gte('created_at', new Date(Date.now() - hours * 3600_000).toISOString())
    .order('created_at', { ascending: true })
    .limit(MOST);
  if (conversationIds) query = query.in('conversation_id', conversationIds);
  const { data, error } = await query;
  if (error) throw new Error(`messages: ${error.message}`);
  const rows = (data ?? []) as unknown as Row[];
  console.log(
    `${rows.length} inbound Whapi message(s) without a file in the last ${hours} h${all ? '' : ' for that customer'}${rows.length === MOST ? ` (the oldest ${MOST}; there may be more)` : ''}`
  );
  if (rows.length === 0) return;

  const results = await retryInboundMedia(db, rows, { dryRun: !apply });
  const byRow = new Map(rows.map((row) => [row.id, row]));
  let done = 0;
  for (const result of results) {
    // The file's own name, as the gateway gives it, and only for the one
    // customer the operator asked about. Never the row's text (it is not
    // read): for a photo, a video or a voice note that is the caption.
    console.log(retryReportLine(byRow.get(result.rowId)!, result, !all));
    if (result.outcome === 'stored' || result.outcome === 'available') done++;
  }
  console.log(
    apply
      ? `done: ${done} stored, ${results.length - done} not`
      : `dry run: ${done} can be stored with --apply, ${results.length - done} cannot`
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
