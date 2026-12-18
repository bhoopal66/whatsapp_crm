import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  daysAgoStart,
  lastNDayKeys,
  localDayKey,
} from '@/lib/dashboard/date-utils';
import type { LogAiUsageArgs } from '@/lib/ai/usage';

// Rows are aggregated in-process over a bounded window. An active
// account writes a handful of rows per conversation, so 30 days sits
// comfortably under this cap; we surface `truncated` when it doesn't so
// the UI can say "showing a partial window" rather than under-reporting
// silently.
const MAX_ROWS = 10_000;
const DEFAULT_WINDOW_DAYS = 30;

interface UsageRow {
  created_at: string;
  // The same list as LogAiUsageArgs.mode and byMode below: they change
  // together, or an unlisted mode crashes the panel.
  mode: LogAiUsageArgs['mode'];
  provider: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** 369: USD, set only where the cost is known (call transcription). */
  cost_usd: number | string | null;
}

/**
 * GET /api/ai/usage?days=30  (admin+)
 *
 * Token-spend summary for the account's BYO key over the last `days`
 * (1–90, default 30): totals, per-mode + per-model breakdowns, and a
 * zero-filled daily series for charting. Admin-only, mirroring the
 * `ai_usage_log` SELECT policy — spend is billing-class.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');

    const url = new URL(request.url);
    const rawDays = Number(url.searchParams.get('days'));
    // Guard `>= 1`, not just `isFinite`: a missing/blank param is
    // Number(null)/Number('') === 0, which is finite — without the lower
    // bound the default would never apply and the window would collapse
    // to a single day.
    const days =
      Number.isFinite(rawDays) && rawDays >= 1
        ? Math.min(90, Math.floor(rawDays))
        : DEFAULT_WINDOW_DAYS;

    // Align the query cutoff to the START of the oldest local day we'll
    // chart (not a rolling `now - N*24h` instant). Otherwise rows in the
    // oldest partial day would be counted in the totals but fall outside
    // every daily bucket, so the chart's bars wouldn't sum to the
    // headline total. Local-day boundaries match every other dashboard
    // chart (see lib/dashboard/date-utils).
    const since = daysAgoStart(days - 1);

    const { data, error } = await supabase
      .from('ai_usage_log')
      .select(
        'created_at, mode, provider, model, prompt_tokens, completion_tokens, total_tokens, cost_usd'
      )
      .eq('account_id', accountId)
      .gte('created_at', since.toISOString())
      .order('created_at', { ascending: false })
      .limit(MAX_ROWS + 1);

    if (error) {
      console.error('[ai/usage GET] fetch error:', error);
      return NextResponse.json(
        { error: 'Failed to load usage' },
        { status: 500 }
      );
    }

    const all = (data ?? []) as UsageRow[];
    const truncated = all.length > MAX_ROWS;
    const rows = truncated ? all.slice(0, MAX_ROWS) : all;

    // Totals.
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    let transcribeCostUsd = 0;

    // Per-mode + per-model tallies.
    const byMode: Record<
      LogAiUsageArgs['mode'],
      { calls: number; tokens: number }
    > = {
      auto_reply: { calls: 0, tokens: 0 },
      draft: { calls: 0, tokens: 0 },
      translate: { calls: 0, tokens: 0 },
      hr_agent: { calls: 0, tokens: 0 },
      kb_learn: { calls: 0, tokens: 0 },
      chat_assist: { calls: 0, tokens: 0 },
      meeting_notes: { calls: 0, tokens: 0 },
      call_transcribe: { calls: 0, tokens: 0 },
      brain_test: { calls: 0, tokens: 0 },
      call_review: { calls: 0, tokens: 0 },
      staff_assist: { calls: 0, tokens: 0 },
      case_withdrawal: { calls: 0, tokens: 0 },
      owner_draft: { calls: 0, tokens: 0 },
      deal_room_summary: { calls: 0, tokens: 0 },
      morning_brief: { calls: 0, tokens: 0 },
    };
    const modelMap = new Map<
      string,
      { model: string; provider: string; calls: number; tokens: number }
    >();

    // Zero-filled daily buckets so the chart shows quiet days as gaps,
    // not missing points. Local-day keys, oldest → newest — the same
    // helper every other dashboard chart uses, so day boundaries agree.
    const daily = new Map<
      string,
      { date: string; tokens: number; calls: number }
    >();
    for (const key of lastNDayKeys(days)) {
      daily.set(key, { date: key, tokens: 0, calls: 0 });
    }

    for (const r of rows) {
      promptTokens += r.prompt_tokens;
      completionTokens += r.completion_tokens;
      totalTokens += r.total_tokens;
      // numeric comes back as a number or a string; NULL = not known.
      const cost = Number(r.cost_usd ?? 0);
      if (Number.isFinite(cost)) {
        costUsd += cost;
        if (r.mode === 'call_transcribe') transcribeCostUsd += cost;
      }

      // `mode` is DB-CHECK-constrained to the values above (369).
      byMode[r.mode].calls += 1;
      byMode[r.mode].tokens += r.total_tokens;

      const mk = `${r.provider}:${r.model}`;
      const m = modelMap.get(mk) ?? {
        model: r.model,
        provider: r.provider,
        calls: 0,
        tokens: 0,
      };
      m.calls += 1;
      m.tokens += r.total_tokens;
      modelMap.set(mk, m);

      const bucket = daily.get(localDayKey(r.created_at));
      if (bucket) {
        bucket.tokens += r.total_tokens;
        bucket.calls += 1;
      }
    }

    const byModel = [...modelMap.values()].sort((a, b) => b.tokens - a.tokens);

    return NextResponse.json({
      window_days: days,
      truncated,
      totals: {
        calls: rows.length,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
        cost_usd: Math.round(costUsd * 1e6) / 1e6,
      },
      by_mode: {
        ...byMode,
        call_transcribe: {
          ...byMode.call_transcribe,
          cost_usd: Math.round(transcribeCostUsd * 1e6) / 1e6,
        },
      },
      by_model: byModel,
      daily: [...daily.values()],
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
