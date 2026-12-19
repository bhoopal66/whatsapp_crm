import { supabaseAdmin } from '@/lib/automations/admin-client';
import { cachedSchemaStatus } from '@/lib/db-schema/check';

// GET /api/schemaz: does the database have every migration this build
// knows (src/lib/db-schema)? 200 { ok: true }, else 503 { ok: false }:
// a file is missing, 462 (the check itself) is not applied, or the check
// failed. Like /api/readyz, no session and no detail: which files are
// missing is shown to admins in Settings -> Database. The answer is kept
// for five minutes. Separate from /api/readyz on purpose: a missing
// migration should alert someone (the Uptime workflow), not take the
// instance out of a load balancer.

export const dynamic = 'force-dynamic';

export async function GET() {
  const { state } = await cachedSchemaStatus(supabaseAdmin());
  const ok = state === 'ok';
  return Response.json(
    { ok },
    { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } }
  );
}
