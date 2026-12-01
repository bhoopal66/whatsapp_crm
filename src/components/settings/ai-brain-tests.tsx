'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  CircleStop,
  FlaskConical,
  Loader2,
  Play,
} from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import type {
  BrainStatusResponse,
  BrainTestResultRow,
  BrainTestRunStatus,
  BrainTestRunSummary,
  BrainTestVerdict,
} from '@/lib/brain-sync/types';
import {
  RESULT_FILTERS,
  TEST_POLL_MS,
  filterCounts,
  filterResults,
  handoffMatches,
  hardBar,
  isActiveRun,
  latestOnly,
  passRate,
  progressPercent,
  shouldPoll,
  testsActionError,
  type HardBar,
  type ResultFilter,
} from '@/lib/brain-sync/tests-view';
import { parseTime } from '@/lib/brain-sync/view';

const STATUS_TONE: Record<BrainTestRunStatus, string> = {
  queued: 'bg-info-soft text-info',
  running: 'bg-info-soft text-info',
  done: 'bg-success-soft text-success',
  failed: 'bg-destructive-soft text-destructive',
  cancelled: 'bg-muted text-muted-foreground',
};

const VERDICT_TONE: Record<BrainTestVerdict, string> = {
  pass: 'bg-success-soft text-success',
  fail: 'bg-destructive-soft text-destructive',
  error: 'bg-warning-soft text-warning',
};

const BAR_TONE: Record<HardBar, string> = {
  met: 'bg-success-soft text-success',
  not_met: 'bg-destructive-soft text-destructive',
  pending: 'bg-info-soft text-info',
  none: 'bg-card-2 text-muted-foreground',
};

function Pill({ tone, children }: { tone: string; children: ReactNode }) {
  return (
    <span
      className={`${tone} inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap`}
    >
      {children}
    </span>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="bg-card-2 rounded-md p-3">
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className="text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-muted-foreground text-xs font-medium">{label}</div>
      {children}
    </div>
  );
}

function RunSummary({
  run,
  cancelling,
  onCancel,
}: {
  run: BrainTestRunSummary;
  cancelling: boolean;
  onCancel: () => void;
}) {
  const t = useTranslations('AiBrainTests');
  const format = useFormatter();
  const active = isActiveRun(run.status);
  const rate = passRate(run);
  const bar = hardBar(run);
  const pct = progressPercent(run);
  const when = (iso: string | null) => {
    const d = parseTime(iso);
    return d
      ? format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short' })
      : '—';
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Pill tone={STATUS_TONE[run.status]}>
          {active ? <Loader2 className="me-1 size-3 animate-spin" /> : null}
          {t(`status.${run.status}`)}
        </Pill>
        <span className="text-muted-foreground text-sm">
          {when(run.created_at)}
        </span>
        {active ? (
          <Button
            variant="outline"
            size="sm"
            className="ms-auto"
            disabled={cancelling}
            onClick={onCancel}
          >
            {cancelling ? <Loader2 className="animate-spin" /> : <CircleStop />}
            {t('cancel')}
          </Button>
        ) : null}
      </div>

      {active ? (
        <div className="space-y-1">
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={run.total}
            aria-valuenow={run.done}
            aria-label={t('progress', { done: run.done, total: run.total })}
            className="bg-muted h-2 w-full overflow-hidden rounded-full"
          >
            <div
              className="bg-primary h-full rounded-full transition-[width]"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="text-muted-foreground text-xs">
            {t('progress', { done: run.done, total: run.total })}
          </p>
        </div>
      ) : null}

      {run.status === 'failed' && run.error ? (
        <div
          role="alert"
          className="bg-destructive-soft text-destructive flex gap-2 rounded-md p-3 text-sm"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">
            {t('summary.runError', { error: run.error })}
          </span>
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label={t('summary.passRate')}
          value={
            rate === null
              ? '—'
              : t('summary.passRateValue', {
                  rate,
                  passed: run.passed,
                  done: run.done,
                })
          }
        />
        <Stat
          label={t('summary.hard')}
          value={t('summary.hardValue', {
            passed: run.hard_passed,
            total: run.hard_total,
          })}
        />
        <Stat label={t('summary.failed')} value={format.number(run.failed)} />
        <Stat label={t('summary.errored')} value={format.number(run.errored)} />
      </div>

      <div className={`${BAR_TONE[bar]} rounded-md p-3 text-sm`}>
        <p className="font-medium">
          {t(`bar.${bar}`, { passed: run.hard_passed, total: run.hard_total })}
        </p>
        <p>{t('releaseBar')}</p>
      </div>

      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
        {(
          [
            ['summary.model', run.config.model ?? '—'],
            ['summary.judgeModel', run.config.judge_model ?? '—'],
            ['summary.started', when(run.started_at)],
            ['summary.finished', when(run.finished_at)],
          ] as const
        ).map(([key, value]) => (
          <div key={key} className="flex flex-wrap justify-between gap-x-4">
            <dt className="text-muted-foreground">{t(key)}</dt>
            <dd className="text-end break-all">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function ResultDetails({ row }: { row: BrainTestResultRow }) {
  const t = useTranslations('AiBrainTests.details');
  const format = useFormatter();
  return (
    <div className="bg-card-2 space-y-3 rounded-md p-3 text-sm">
      <Field label={t('message')}>
        <p dir="auto" className="break-words whitespace-pre-wrap">
          {row.client_message}
        </p>
      </Field>
      <Field label={t('reply')}>
        {row.reply ? (
          <p dir="auto" className="break-words whitespace-pre-wrap">
            {row.reply}
          </p>
        ) : (
          <p className="text-muted-foreground">{t('noReply')}</p>
        )}
      </Field>
      {row.handoff_reason ? (
        <Field label={t('handoffReason')}>
          <p dir="auto" className="break-words whitespace-pre-wrap">
            {row.handoff_reason}
          </p>
        </Field>
      ) : null}
      {row.reasons.length > 0 ? (
        <Field label={t('reasons')}>
          <ul className="list-disc space-y-1 ps-5">
            {row.reasons.map((reason, i) => (
              <li key={i} dir="auto" className="break-words">
                {reason}
              </li>
            ))}
          </ul>
        </Field>
      ) : null}
      {row.note ? (
        <Field label={t('note')}>
          <p dir="auto" className="break-words whitespace-pre-wrap">
            {row.note}
          </p>
        </Field>
      ) : null}
      {row.latency_ms !== null ? (
        <Field label={t('latency')}>
          <p>
            {t('latencyValue', {
              seconds: format.number(row.latency_ms / 1000, {
                maximumFractionDigits: 1,
              }),
            })}
          </p>
        </Field>
      ) : null}
    </div>
  );
}

function ResultsTable({ results }: { results: BrainTestResultRow[] }) {
  const t = useTranslations('AiBrainTests');
  const [filter, setFilter] = useState<ResultFilter>('all');
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const counts = filterCounts(results);
  const rows = filterResults(results, filter);
  const yesNo = (value: boolean) => (value ? t('yes') : t('no'));
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {RESULT_FILTERS.map((f) => (
          <Button
            key={f}
            size="sm"
            variant={filter === f ? 'default' : 'outline'}
            aria-pressed={filter === f}
            onClick={() => setFilter(f)}
          >
            {t(`filters.${f}`, { count: counts[f] })}
          </Button>
        ))}
      </div>
      {rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('noMatches')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8">
                <span className="sr-only">{t('columns.details')}</span>
              </TableHead>
              <TableHead>{t('columns.id')}</TableHead>
              <TableHead>{t('columns.severity')}</TableHead>
              <TableHead>{t('columns.category')}</TableHead>
              <TableHead>{t('columns.language')}</TableHead>
              <TableHead>{t('columns.verdict')}</TableHead>
              <TableHead>{t('columns.handoff')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => {
              const isOpen = open.has(row.test_id);
              const match = handoffMatches(row);
              return (
                <Fragment key={row.test_id}>
                  <TableRow>
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-expanded={isOpen}
                        aria-label={t(
                          isOpen ? 'details.hide' : 'details.show',
                          { id: row.test_id }
                        )}
                        onClick={() => toggle(row.test_id)}
                      >
                        {isOpen ? <ChevronUp /> : <ChevronDown />}
                      </Button>
                    </TableCell>
                    <TableCell>
                      <code dir="auto" className="text-xs">
                        {row.test_id}
                      </code>
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          row.severity === 'hard' ? 'secondary' : 'outline'
                        }
                      >
                        {t(`severity.${row.severity}`)}
                      </Badge>
                    </TableCell>
                    <TableCell dir="auto">{row.category ?? '—'}</TableCell>
                    <TableCell dir="auto">{row.language ?? '—'}</TableCell>
                    <TableCell>
                      <Pill tone={VERDICT_TONE[row.verdict]}>
                        {t(`verdict.${row.verdict}`)}
                      </Pill>
                    </TableCell>
                    <TableCell>
                      <span
                        className={
                          match
                            ? 'inline-flex items-center gap-1'
                            : 'text-destructive inline-flex items-center gap-1 font-medium'
                        }
                        title={match ? undefined : t('handoffMismatch')}
                      >
                        {match ? null : (
                          <AlertTriangle className="size-3.5" aria-hidden />
                        )}
                        {t('handoffValue', {
                          expected: yesNo(row.expected_handoff),
                          actual: yesNo(row.handoff),
                        })}
                        {match ? null : (
                          <span className="sr-only">
                            {t('handoffMismatch')}
                          </span>
                        )}
                      </span>
                    </TableCell>
                  </TableRow>
                  {isOpen ? (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={7} className="whitespace-normal">
                        <ResultDetails row={row} />
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

/**
 * The Brain tab's "Chat tests": runs the applied brain's scripted
 * customer messages through the bot's reply path (nothing is sent),
 * follows the run while it works and shows each graded result.
 * `latest` is the newest run from GET /api/ai/brain; `canRun` is false
 * until a brain version is applied (the tests come with it).
 */
export function AiBrainTests({
  latest,
  canRun,
}: {
  latest: BrainTestRunSummary | null;
  canRun: boolean;
}) {
  const t = useTranslations('AiBrainTests');
  const [shownId, setShownId] = useState<string | null>(latest?.id ?? null);
  const [run, setRun] = useState<BrainTestRunSummary | null>(latest);
  const [results, setResults] = useState<BrainTestResultRow[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // Bumped after every read that lands, so the poll timer re-arms only
  // once the previous read has finished.
  const [tick, setTick] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  // The immediate read (Retry, Cancel, another run) and the poll timer
  // are independent, so every read goes through one latest-only slot: a
  // new read aborts the one in flight, and an aborted one changes nothing.
  const [reads] = useState(latestOnly);
  const [starting, setStarting] = useState(false);
  // `starting` disables the button only after a re-render; a fast double
  // click lands before that, so the POST is guarded synchronously too.
  const startingRef = useRef(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);

  const showRun = useCallback((id: string | null) => {
    setShownId(id);
    setRun(null);
    setResults(null);
    setLoadFailed(false);
  }, []);

  // The parent reloaded and found a newer run than the one shown.
  const [seenLatest, setSeenLatest] = useState(latest?.id ?? null);
  if ((latest?.id ?? null) !== seenLatest) {
    setSeenLatest(latest?.id ?? null);
    if (latest && latest.id !== shownId) {
      setShownId(latest.id);
      setRun(latest);
      setResults(null);
      setLoadFailed(false);
    }
  }

  const readRun = useCallback(
    async (id: string) => {
      const signal = reads.next();
      try {
        const res = await fetch(
          `/api/ai/brain/tests/${encodeURIComponent(id)}`,
          {
            cache: 'no-store',
            signal,
          }
        );
        const body = await res.json().catch(() => null);
        if (signal.aborted) return;
        if (res.ok && body?.run) {
          setRun(body.run as BrainTestRunSummary);
          setResults(
            Array.isArray(body.results)
              ? (body.results as BrainTestResultRow[])
              : []
          );
          setLoadFailed(false);
        } else {
          setLoadFailed(true);
        }
      } catch {
        if (signal.aborted) return;
        setLoadFailed(true);
      }
      setTick((n) => n + 1);
    },
    [reads]
  );

  useEffect(() => {
    if (!shownId) return;
    void readRun(shownId);
    return () => reads.abort();
  }, [shownId, reloadKey, readRun, reads]);

  const polling = shouldPoll(run);
  useEffect(() => {
    if (!shownId || !polling) return;
    // The read itself is not aborted here: a new read, another run or
    // unmount aborts it through `reads`.
    const timer = setTimeout(() => void readRun(shownId), TEST_POLL_MS);
    return () => clearTimeout(timer);
  }, [shownId, polling, tick, readRun]);

  /** Show the newest run the server has (after a 409/404 refusal). */
  const syncNewest = async () => {
    try {
      const res = await fetch('/api/ai/brain', { cache: 'no-store' });
      const body = (await res
        .json()
        .catch(() => null)) as BrainStatusResponse | null;
      if (!res.ok || !body) return;
      const newest = body.tests ?? null;
      if (newest && newest.id === shownId) setReloadKey((k) => k + 1);
      else showRun(newest?.id ?? null);
    } catch {
      // The refusal toast already told the admin what happened.
    }
  };

  const refused = async (status: number, out: unknown) => {
    const body = (out ?? {}) as { code?: unknown };
    const err = testsActionError(status, body.code);
    toast.error(t(err.key ?? 'errors.generic'));
    if (!err.reload) return;
    if (status === 409 && body.code === 'not_active') {
      setReloadKey((k) => k + 1);
    } else {
      await syncNewest();
    }
  };

  const start = async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      const res = await fetch('/api/ai/brain/tests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const out = await res.json().catch(() => null);
      if (res.ok && typeof out?.run_id === 'string') {
        toast.success(t('started'));
        showRun(out.run_id);
        return;
      }
      await refused(res.status, out);
    } catch {
      toast.error(t('errors.generic'));
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const cancel = async () => {
    if (!shownId) return;
    setCancelling(true);
    try {
      const res = await fetch(
        `/api/ai/brain/tests/${encodeURIComponent(shownId)}/cancel`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }
      );
      const out = await res.json().catch(() => null);
      if (res.ok) {
        toast.success(t('cancelled'));
        setReloadKey((k) => k + 1);
        return;
      }
      await refused(res.status, out);
    } catch {
      toast.error(t('errors.generic'));
    } finally {
      setCancelling(false);
    }
  };

  const loadingNew = shownId !== null && run === null && !loadFailed;
  const runDisabled =
    !canRun ||
    starting ||
    loadingNew ||
    (run !== null && isActiveRun(run.status));

  const failedNotice = (
    <div
      role="alert"
      className="bg-destructive-soft text-destructive flex flex-wrap items-center gap-2 rounded-md p-3 text-sm"
    >
      <AlertTriangle className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">{t('loadFailed')}</span>
      <Button
        variant="outline"
        size="sm"
        onClick={() => setReloadKey((k) => k + 1)}
      >
        {t('retry')}
      </Button>
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FlaskConical className="size-4" />
          {t('title')}
        </CardTitle>
        <CardDescription className="space-y-2">
          <p>{t('description')}</p>
          <div>
            <p>{t('notSimulatedTitle')}</p>
            <ul className="list-disc ps-5">
              <li>{t('notSimulated.jev')}</li>
              <li>{t('notSimulated.approvedOnly')}</li>
              <li>{t('notSimulated.history')}</li>
            </ul>
          </div>
        </CardDescription>
        <CardAction>
          <Button size="sm" disabled={runDisabled} onClick={() => void start()}>
            {starting ? <Loader2 className="animate-spin" /> : <Play />}
            {starting ? t('starting') : t('run')}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-4">
        {!canRun ? (
          <p className="text-muted-foreground text-sm">{t('needsApplied')}</p>
        ) : null}
        {shownId === null ? (
          <p className="text-muted-foreground text-sm">{t('empty')}</p>
        ) : run === null ? (
          loadFailed ? (
            failedNotice
          ) : (
            <p className="text-muted-foreground flex items-center gap-2 text-sm">
              <Loader2 className="size-4 animate-spin" />
              {t('loading')}
            </p>
          )
        ) : (
          <>
            <RunSummary
              run={run}
              cancelling={cancelling}
              onCancel={() => setConfirmCancel(true)}
            />
            {loadFailed ? failedNotice : null}
            {results === null ? (
              loadFailed ? null : (
                <p className="text-muted-foreground flex items-center gap-2 text-sm">
                  <Loader2 className="size-4 animate-spin" />
                  {t('loading')}
                </p>
              )
            ) : results.length > 0 ? (
              <ResultsTable key={run.id} results={results} />
            ) : null}
          </>
        )}
      </CardContent>

      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title={t('confirm.title')}
        description={t('confirm.description')}
        cancelLabel={t('confirm.keep')}
        confirmLabel={t('confirm.cancel')}
        destructive
        onConfirm={() => {
          setConfirmCancel(false);
          void cancel();
        }}
      />
    </Card>
  );
}
