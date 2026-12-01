'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { AlertTriangle, BrainCircuit, Loader2, RefreshCw } from 'lucide-react';

import { Skeleton } from '@/components/dashboard/skeleton';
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
  BrainApplySummary,
  BrainRunRow,
  BrainStatusResponse,
} from '@/lib/brain-sync/types';
import {
  actionError,
  canRollBackTo,
  commitUrl,
  indexFailures,
  parseTime,
  shortHash,
  summaryChips,
  updateState,
} from '@/lib/brain-sync/view';
import { BrainPreviewCard } from './ai-brain-preview';
import { AiBrainTests } from './ai-brain-tests';

type Pending =
  | { kind: 'apply'; hash: string }
  /** Re-apply the applied bundle to repair drift (`force`). */
  | { kind: 'repair'; hash: string }
  | { kind: 'rollback'; runId: string; hash: string };

/** Relative time ("3 minutes ago"), or `fallback` for a missing date. */
function When({
  iso,
  now,
  fallback = '—',
}: {
  iso: string | null | undefined;
  now: number;
  fallback?: string;
}) {
  const format = useFormatter();
  const d = parseTime(iso);
  if (!d) return <span className="text-muted-foreground">{fallback}</span>;
  return (
    <time
      dateTime={d.toISOString()}
      title={format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short' })}
    >
      {format.relativeTime(d, now)}
    </time>
  );
}

function Commit({
  repo,
  sha,
}: {
  repo: string | null | undefined;
  sha: string | null | undefined;
}) {
  if (!sha) return <span className="text-muted-foreground">—</span>;
  const url = commitUrl(repo, sha);
  const text = <code className="text-xs">{shortHash(sha, 7)}</code>;
  return url ? (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary underline-offset-4 hover:underline"
    >
      {text}
    </a>
  ) : (
    text
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-end">{children}</span>
    </div>
  );
}

/**
 * A coloured notice. `status` (the default) for a state that is simply
 * there when the card renders (mirror error, invalid bundle); `alert`
 * only for what interrupts, such as a failed load.
 */
function Notice({
  tone,
  live = 'status',
  children,
}: {
  tone: 'warning' | 'destructive';
  live?: 'status' | 'alert';
  children: ReactNode;
}) {
  return (
    <div
      role={live}
      className={
        tone === 'warning'
          ? 'bg-warning-soft text-warning flex gap-2 rounded-md p-3 text-sm'
          : 'bg-destructive-soft text-destructive flex gap-2 rounded-md p-3 text-sm'
      }
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 space-y-1 break-words">{children}</div>
    </div>
  );
}

function SourceCard({
  mirror,
  now,
}: {
  mirror: BrainStatusResponse['mirror'];
  now: number;
}) {
  const t = useTranslations('AiBrain.source');
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {mirror ? (
          <>
            <Row label={t('repo')}>
              <code className="text-xs">
                {mirror.repo ?? t('unknown')}
                {mirror.branch ? `@${mirror.branch}` : ''}
              </code>
            </Row>
            <Row label={t('commit')}>
              <Commit repo={mirror.repo} sha={mirror.commit} />
            </Row>
            <Row label={t('committed')}>
              <When iso={mirror.committed_at} now={now} />
            </Row>
            <Row label={t('fetched')}>
              <When iso={mirror.fetched_at} now={now} />
            </Row>
            {mirror.ok ? null : (
              <Notice tone="warning">
                {mirror.error
                  ? t('error', { error: mirror.error })
                  : t('errorUnknown')}
              </Notice>
            )}
          </>
        ) : (
          <p className="text-muted-foreground text-sm">{t('none')}</p>
        )}
      </CardContent>
    </Card>
  );
}

function BundleCard({ bundle }: { bundle: BrainStatusResponse['bundle'] }) {
  const t = useTranslations('AiBrain.bundle');
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        {bundle?.state === 'ok' ? (
          <CardAction>
            <span className="bg-success-soft text-success rounded-full px-2 py-0.5 text-xs font-medium">
              {t('valid')}
            </span>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-2">
        {!bundle ? (
          <p className="text-muted-foreground text-sm">{t('none')}</p>
        ) : bundle.state === 'ok' ? (
          <>
            <code className="text-xs">{shortHash(bundle.hash)}</code>
            <p className="text-sm">{t('counts', bundle.counts)}</p>
          </>
        ) : bundle.state === 'invalid' ? (
          <Notice tone="destructive">
            <p className="font-medium">
              {t('invalidTitle')} · <code>{shortHash(bundle.hash)}</code>
            </p>
            <p>{t('invalid')}</p>
            <ul className="list-disc space-y-0.5 ps-4">
              {bundle.issues.map((issue, i) => (
                <li key={`${issue.path}-${i}`}>
                  <code className="text-xs">{issue.path}</code>: {issue.message}
                </li>
              ))}
            </ul>
          </Notice>
        ) : (
          <Notice tone="warning">
            {t(bundle.state, { detail: bundle.detail })}
          </Notice>
        )}
      </CardContent>
    </Card>
  );
}

function AppliedCard({
  applied,
  bundle,
  drift,
  now,
}: {
  applied: BrainStatusResponse['applied'];
  bundle: BrainStatusResponse['bundle'];
  drift: boolean;
  now: number;
}) {
  const t = useTranslations('AiBrain.applied');
  const state = updateState(applied, bundle);
  const drifted = state === 'up_to_date' && drift;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        {state ? (
          <CardAction>
            <span
              className={
                drifted
                  ? 'bg-warning-soft text-warning rounded-full px-2 py-0.5 text-xs font-medium'
                  : state === 'up_to_date'
                    ? 'bg-success-soft text-success rounded-full px-2 py-0.5 text-xs font-medium'
                    : 'bg-info-soft text-info rounded-full px-2 py-0.5 text-xs font-medium'
              }
            >
              {drifted
                ? t('drifted')
                : state === 'up_to_date'
                  ? t('upToDate')
                  : t('updateAvailable')}
            </span>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-2">
        {applied ? (
          <>
            <Row label={t('version')}>
              <code className="text-xs">{shortHash(applied.hash)}</code>
            </Row>
            <Row label={t('when')}>
              <When iso={applied.at} now={now} />
            </Row>
            <Row label={t('by')}>{applied.by_name ?? '—'}</Row>
          </>
        ) : (
          <p className="text-muted-foreground text-sm">{t('nothing')}</p>
        )}
      </CardContent>
    </Card>
  );
}

function SummaryChips({ summary }: { summary: BrainApplySummary }) {
  const t = useTranslations('AiBrain.summary');
  const chips = summaryChips(summary);
  const failed = indexFailures(summary);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-1">
        {chips.length === 0 ? (
          <span className="text-muted-foreground text-xs">{t('none')}</span>
        ) : (
          chips.map((chip) => (
            <Badge key={chip.key} variant="outline">
              {t(chip.key.replace('summary.', ''), chip.values)}
            </Badge>
          ))
        )}
        {summary.index?.words_only ? (
          <Badge variant="outline" title={t('wordsOnlyTitle')}>
            {t('wordsOnly')}
          </Badge>
        ) : null}
      </div>
      {failed.length > 0 ? (
        <div className="text-warning flex items-start gap-1 text-xs">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" />
          <div className="space-y-0.5">
            <p>
              {t('indexFailed', {
                count: failed.length,
                keys: failed.map((f) => f.key).join(', '),
              })}
            </p>
            <p>{t('indexFailedHint')}</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function HistoryCard({
  runs,
  appliedHash,
  repo,
  now,
  busy,
  onRollback,
}: {
  runs: BrainRunRow[];
  appliedHash: string | null;
  repo: string | null;
  now: number;
  busy: boolean;
  onRollback: (run: BrainRunRow) => void;
}) {
  const t = useTranslations('AiBrain.history');
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
      </CardHeader>
      <CardContent>
        {runs.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('empty')}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('when')}</TableHead>
                <TableHead>{t('action')}</TableHead>
                <TableHead>{t('version')}</TableHead>
                <TableHead>{t('by')}</TableHead>
                <TableHead>{t('changes')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.map((run) => (
                <TableRow key={run.id}>
                  <TableCell className="whitespace-nowrap">
                    <When iso={run.created_at} now={now} />
                  </TableCell>
                  <TableCell>
                    <span className="flex flex-wrap items-center gap-1">
                      {run.status === 'failed'
                        ? t('failed')
                        : run.kind === 'rollback'
                          ? t('rollback')
                          : run.summary?.repair
                            ? t('repair')
                            : t('apply')}
                      {run.current ? (
                        <span className="bg-success-soft text-success rounded-full px-2 py-0.5 text-xs font-medium">
                          {t('current')}
                        </span>
                      ) : null}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="flex flex-col gap-0.5">
                      <Commit repo={repo} sha={run.bundle_commit} />
                      <code className="text-muted-foreground text-xs">
                        {shortHash(run.bundle_hash)}
                      </code>
                    </span>
                  </TableCell>
                  <TableCell>{run.actor_name ?? '—'}</TableCell>
                  <TableCell className="whitespace-normal">
                    <SummaryChips summary={run.summary} />
                  </TableCell>
                  <TableCell className="text-end">
                    {canRollBackTo(run, appliedHash) ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => onRollback(run)}
                      >
                        {t('rollbackButton')}
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function BrainLoading() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-24 w-full" />
      <div className="grid gap-4 md:grid-cols-3">
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
      </div>
      <Skeleton className="h-48 w-full" />
    </div>
  );
}

/**
 * Settings → AI Agents → Brain: the company brain version the server
 * fetched, whether it is valid, what applying it would change, Apply,
 * and the history with Roll back. Owner/admin only (the area hides the
 * tab; the routes refuse everyone else).
 */
export function AiBrain({
  onApplied,
}: {
  /**
   * Called after every successful apply, rollback or re-apply, so the
   * host can re-read what the bundle rewrote (the other AI tabs).
   */
  onApplied?: () => void;
} = {}) {
  const t = useTranslations('AiBrain');
  const [data, setData] = useState<BrainStatusResponse | null>(null);
  const [now, setNow] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  // The dialog's wording comes from the last action asked, which is
  // never cleared: confirming clears `pending` before the close
  // animation ends, and a rollback dialog would otherwise read "Apply
  // version ?" while it fades out.
  const [asked, setAsked] = useState<Pending | null>(null);
  const ask = (action: Pending) => {
    setAsked(action);
    setPending(action);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/brain', { cache: 'no-store' });
      const body = await res.json().catch(() => null);
      if (res.ok && body) {
        setData(body as BrainStatusResponse);
        setFailed(false);
      } else {
        setFailed(true);
        toast.error(t(actionError(res.status, body?.code).key ?? 'loadFailed'));
      }
    } catch {
      setFailed(true);
      toast.error(t('loadFailed'));
    } finally {
      setNow(Date.now());
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const summaryText = (summary: BrainApplySummary | undefined) => {
    const chips = summaryChips(summary);
    return chips.length === 0
      ? t('summary.none')
      : chips.map((c) => t(c.key, c.values)).join(' · ');
  };

  const run = async (action: Pending) => {
    const base = data?.applied?.hash ?? null;
    const [url, body] =
      action.kind === 'apply'
        ? ['/api/ai/brain/apply', { bundle_hash: action.hash, base_hash: base }]
        : action.kind === 'repair'
          ? [
              '/api/ai/brain/apply',
              { bundle_hash: action.hash, base_hash: base, force: true },
            ]
          : [
              '/api/ai/brain/rollback',
              { run_id: action.runId, base_hash: base },
            ];
    setBusy(true);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => null);
      if (res.ok) {
        if (out?.status === 'no_change') {
          toast.info(t('done.noChange'));
        } else {
          const text = summaryText(out?.summary);
          toast.success(
            action.kind === 'apply'
              ? t('done.applied', { summary: text })
              : action.kind === 'repair'
                ? t('done.repaired', { summary: text })
                : t('done.rolledBack', { summary: text })
          );
        }
        onApplied?.();
        await load();
        return;
      }
      const err = actionError(res.status, out?.code);
      toast.error(t(err.key ?? 'errors.generic'));
      if (err.reload) await load();
    } catch {
      toast.error(t('errors.generic'));
    } finally {
      setBusy(false);
    }
  };

  const header = (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BrainCircuit className="size-4" />
          {t('title')}
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
        <CardAction>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void load()}
            disabled={loading || busy}
          >
            {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t('refresh')}
          </Button>
        </CardAction>
      </CardHeader>
    </Card>
  );

  if (!data) {
    return (
      <div className="space-y-4">
        {loading ? (
          <BrainLoading />
        ) : failed ? (
          <>
            {header}
            <Notice tone="destructive" live="alert">
              {t('loadFailed')}
            </Notice>
          </>
        ) : null}
      </div>
    );
  }

  if (!data.enabled) {
    return (
      <div className="space-y-4">
        {header}
        <Card>
          <CardHeader>
            <CardTitle>{t('off.title')}</CardTitle>
            <CardDescription>
              {t(
                data.reason === 'not_allowed'
                  ? 'off.not_allowed'
                  : 'off.not_configured'
              )}
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  const bundle = data.bundle;
  const repo = data.mirror?.repo ?? null;
  const askedHash = asked ? shortHash(asked.hash) : '';

  return (
    <div className="space-y-4">
      {header}
      <div className="grid gap-4 md:grid-cols-3">
        <SourceCard mirror={data.mirror} now={now} />
        <BundleCard bundle={bundle} />
        <AppliedCard
          applied={data.applied}
          bundle={bundle}
          drift={data.drift}
          now={now}
        />
      </div>

      {data.preview && bundle?.state === 'ok' ? (
        <BrainPreviewCard
          preview={data.preview}
          bundleHash={bundle.hash}
          busy={busy}
          repair={data.drift}
          onApply={() =>
            ask({
              kind: data.drift ? 'repair' : 'apply',
              hash: bundle.hash,
            })
          }
        />
      ) : null}

      <HistoryCard
        runs={data.runs}
        appliedHash={data.applied?.hash ?? null}
        repo={repo}
        now={now}
        busy={busy}
        onRollback={(r) =>
          ask({ kind: 'rollback', runId: r.id, hash: r.bundle_hash })
        }
      />

      <AiBrainTests latest={data.tests} canRun={data.applied !== null} />

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        title={
          asked?.kind === 'rollback'
            ? t('confirm.rollbackTitle', { hash: askedHash })
            : asked?.kind === 'repair'
              ? t('confirm.repairTitle', { hash: askedHash })
              : t('confirm.applyTitle', { hash: askedHash })
        }
        description={
          asked?.kind === 'rollback'
            ? `${t('confirm.description')} ${t('confirm.rollbackNote')}`
            : t('confirm.description')
        }
        cancelLabel={t('confirm.cancel')}
        confirmLabel={
          asked?.kind === 'rollback'
            ? t('confirm.rollback')
            : asked?.kind === 'repair'
              ? t('confirm.repair')
              : t('confirm.apply')
        }
        onConfirm={() => {
          const action = pending;
          setPending(null);
          if (action) void run(action);
        }}
      />
    </div>
  );
}
