/**
 * Give every inbound group file that still points at the gateway's own link
 * a durable copy in the chat-media bucket, before Whapi deletes it (about 30
 * days after it arrived). New files are copied as they arrive; this repairs
 * the rows stored before that copy worked: WhatsApp groups
 * (`whatsapp_group_messages`) and submission groups
 * (`submission_group_messages`, inbound only).
 *
 *   npx tsx scripts/repair-group-media.ts [--apply] [--pace-ms N]
 *       [--limit N] [--only groups|submission-groups]
 *
 *   (default)       dry run: count the rows per table and kind and list
 *                   their ids. Downloads nothing, writes nothing.
 *   --apply         copy each file and point its row at the copy (a
 *                   compare-and-set: a row changed meanwhile keeps its own).
 *   --pace-ms N     pause between two downloads (default 500).
 *   --limit N       handle at most N rows, WhatsApp groups first.
 *   --only ...      one table only.
 *
 * One line per row (id, table, outcome: copied | link-dead | opted-out |
 * changed-meanwhile | failed), then a summary. Exits 0 when nothing failed.
 * A number that opted out of copies (migration 039) keeps Whapi's link.
 *
 * Submission group rows are written only through `sg_set_inbound_media_link`
 * (migration 378): without it that phase stops with "apply migration 378
 * first" and the run exits non-zero. Reads `.env.local`; run on the host.
 * Never prints a URL, a token, a phone number or message text.
 */

// A module, not a global script: other scripts declare USAGE and main too.
export {};

try {
  process.loadEnvFile('.env.local');
} catch {
  // No file: the environment already carries the settings.
}

const USAGE = `usage: npx tsx scripts/repair-group-media.ts [--apply] [--pace-ms N] [--limit N] [--only groups|submission-groups]

  (no flag)    dry run: count and list candidate rows, download and write nothing
  --apply      copy each file into chat-media and point its row at the copy
  --pace-ms N  pause between two downloads (default 500)
  --limit N    handle at most N rows (WhatsApp groups first)
  --only X     groups | submission-groups
  --help       this text`;

async function main() {
  // Imported after loadEnvFile: encryption.ts reads ENCRYPTION_KEY at load.
  const backfill = await import('../src/lib/groups/media-backfill');
  const parsed = backfill.parseBackfillArgs(process.argv.slice(2));
  if (parsed.kind === 'help') {
    console.log(USAGE);
    return;
  }
  if (parsed.kind === 'error') {
    console.error(`${parsed.message}\n\n${USAGE}`);
    process.exit(2);
  }
  const { options } = parsed;

  const url =
    process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error(
      'NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_INTERNAL_URL) and SUPABASE_SERVICE_ROLE_KEY are required'
    );
    process.exit(2);
  }
  if (options.apply && !process.env.ENCRYPTION_KEY) {
    console.error('ENCRYPTION_KEY is required to read the numbers');
    process.exit(2);
  }

  // The mirror stores through this same client.
  const { supabaseAdmin } = await import('../src/lib/flows/admin-client');
  const { copyGroupMessageMedia } =
    await import('../src/lib/groups/inbound-media');
  const { resolveInboundMediaUrl } =
    await import('../src/lib/whatsapp/inbound-pipeline');

  const admin = supabaseAdmin();
  console.log(options.apply ? 'APPLY' : 'DRY RUN (nothing is downloaded)');
  const summary = await backfill.runGroupMediaBackfill(
    {
      admin,
      loadChannel: backfill.cachedChannelLoader(admin),
      copyGroupMessageMedia,
      resolveInboundMediaUrl,
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      log: (line) => console.log(`  ${line}`),
    },
    options
  );

  console.log('\ncandidates');
  for (const [table, kinds] of Object.entries(summary.candidates)) {
    const total = Object.values(kinds).reduce((a, b) => a + b, 0);
    const byKind = Object.entries(kinds)
      .map(([kind, n]) => `${kind} ${n}`)
      .join(', ');
    console.log(`  ${table}: ${total}${byKind ? ` (${byKind})` : ''}`);
  }
  if (options.apply) {
    console.log('outcomes');
    for (const [outcome, n] of Object.entries(summary.outcomes)) {
      console.log(`  ${outcome}: ${n}`);
    }
  }
  if (summary.stopped) {
    console.error(`\nsubmission groups stopped: ${summary.stopped}`);
  }
  process.exit(summary.outcomes.failed || summary.stopped ? 1 : 0);
}

main().catch((error) => {
  // Our own "<table> read failed: <code>", else the code or class only: a
  // foreign message can quote a link or a number.
  const e = error as { code?: unknown; name?: unknown; message?: unknown };
  const message = typeof e?.message === 'string' ? e.message : '';
  const what = / read failed: /.test(message)
    ? message
    : typeof e?.code === 'string'
      ? e.code
      : typeof e?.name === 'string'
        ? e.name
        : 'unknown error';
  console.error(`repair-group-media failed: ${what}`);
  process.exit(1);
});
