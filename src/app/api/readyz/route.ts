import { supabaseAdmin } from '@/lib/automations/admin-client';
import { isShuttingDown } from '@/lib/metrics/shutdown';

// GET /api/readyz — readiness (package 033c): the database answers a
// one-row read within READY_TIMEOUT_MS. 200 { ok: true }, else 503
// { ok: false }. No session and no detail in the body: the reason is
// logged on the server, never sent to an unauthenticated caller.
// After SIGTERM/SIGINT (src/instrumentation.ts) it answers 503 without
// asking the database, so a load balancer drains this instance.

const READY_TIMEOUT_MS = 2_000;

export async function GET() {
  if (isShuttingDown()) return answer(false);
  let ok = false;
  try {
    const { error } = await supabaseAdmin()
      .from('accounts')
      .select('id', { head: true })
      .limit(1)
      .abortSignal(AbortSignal.timeout(READY_TIMEOUT_MS));
    ok = !error;
    if (error)
      console.error(`[readyz] database check failed: ${error.code ?? 'error'}`);
  } catch {
    console.error('[readyz] database check threw');
  }
  return answer(ok);
}

function answer(ok: boolean) {
  return Response.json(
    { ok },
    { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } }
  );
}
