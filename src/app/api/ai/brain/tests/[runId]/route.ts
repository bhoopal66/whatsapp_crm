import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { brainSyncAccess } from '@/lib/brain-sync/access';
import type {
  BrainTestResultRow,
  BrainTestRunSummary,
} from '@/lib/brain-sync/types';

type Params = { params: Promise<{ runId: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RUN_COLUMNS =
  'id, status, created_at, started_at, finished_at, bundle_hash, total, passed, failed, errored, hard_total, hard_passed, config, error';
const RESULT_COLUMNS =
  'test_id, severity, category, language, client_message, reply, handoff, handoff_reason, expected_handoff, verdict, reasons, note, latency_ms';

const NOT_FOUND = {
  error: 'Test run not found.',
  code: 'run_not_found',
} as const;

/** GET /api/ai/brain/tests/[runId]  (admin+) — a run and its results. */
export async function GET(_request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const access = brainSyncAccess(accountId);
    if (!access.enabled) {
      return NextResponse.json(
        { error: 'Brain sync is not available here.', code: access.reason },
        { status: 503 }
      );
    }
    const { runId } = await params;
    if (!UUID.test(runId)) return NextResponse.json(NOT_FOUND, { status: 404 });

    // The admin's own client: RLS limits both reads to admins of the account.
    const { data: run, error: runError } = await supabase
      .from('brain_test_runs')
      .select(RUN_COLUMNS)
      .eq('id', runId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (runError) throw runError;
    if (!run) return NextResponse.json(NOT_FOUND, { status: 404 });

    const { data: rows, error: resultsError } = await supabase
      .from('brain_test_results')
      .select(RESULT_COLUMNS)
      .eq('run_id', runId)
      .order('test_id', { ascending: true });
    if (resultsError) throw resultsError;
    const results = (rows ?? []) as unknown as BrainTestResultRow[];

    const summary: BrainTestRunSummary = {
      ...(run as unknown as Omit<BrainTestRunSummary, 'done'>),
      done: results.length,
    };
    return NextResponse.json({ run: summary, results });
  } catch (err) {
    return toErrorResponse(err);
  }
}
