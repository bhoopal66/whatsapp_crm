'use client';

// The call analysis trial (migration 448, docs/call-trial.md): Together
// AI's speech model on the recordings of two people, how good the text is
// and what it costs. Owners and admins only: the route's layout and every
// API route check it. This page drives the run: while it is open it asks
// the server for step after step; nothing is sent before Start.

import { Info } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { EmptyState } from '@/components/dashboard/empty-state';
import { Skeleton } from '@/components/dashboard/skeleton';
import { Button } from '@/components/ui/button';
import { putRow, trialTotals } from '@/lib/call-trial/report';
import { pageRun, type RunEnd } from '@/lib/call-trial/runner';
import type {
  StepOutcome,
  TrialOverview,
  TrialRow,
} from '@/lib/call-trial/types';

import { CallSheet } from './call-sheet';
import { KeyCard } from './key-card';
import { PickCard } from './pick-card';
import { TrialResults } from './results';
import { RunCard, type RunState } from './run-card';
import { send } from './send';

type Problem = 'load' | 'notMigrated';

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function readOverview(): Promise<TrialOverview | Problem> {
  const res = await send('/api/call-trial', 'GET');
  if (res?.ok && res.body) return res.body as unknown as TrialOverview;
  return res?.body?.code === 'not_migrated' ? 'notMigrated' : 'load';
}

export function CallTrialView() {
  const t = useTranslations('CallTrial');
  const locale = useLocale();
  const [data, setData] = useState<TrialOverview | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [run, setRun] = useState<RunState>('idle');
  const [end, setEnd] = useState<RunEnd | null>(null);
  const [queueing, setQueueing] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [trial] = useState(() =>
    pageRun({
      onRow: (row) =>
        setData((was) => was && { ...was, rows: putRow(was.rows, row) }),
      reload: async () => {
        const got = await readOverview();
        if (typeof got !== 'string') setData(got);
      },
      sleep,
    })
  );

  const show = useCallback((got: TrialOverview | Problem) => {
    if (typeof got === 'string') {
      setProblem(got);
      return;
    }
    setProblem(null);
    setData(got);
  }, []);

  useEffect(() => {
    trial.shown(true);
    void readOverview().then(show);
    // Leaving the page pauses the run; a step under way is finished by
    // the server, and the next visit continues.
    return () => trial.shown(false);
  }, [show, trial]);

  const change = useCallback(
    (next: (was: TrialOverview) => Partial<TrialOverview>) =>
      setData((was) => was && { ...was, ...next(was) }),
    []
  );

  const go = useCallback(async () => {
    const ended = trial.go(async () => {
      const res = await send('/api/call-trial/step', 'POST', { locale });
      if (res?.status === 429) return 'busy';
      return res?.ok && res.body
        ? (res.body as unknown as StepOutcome)
        : 'error';
    });
    if (!ended) return;
    setEnd(null);
    setRun('running');
    const result = await ended;
    setRun('idle');
    setEnd(result);
  }, [locale, trial]);

  /** Start, retry and clear answer the rows as they are now. */
  const queue = useCallback(
    async (body: Record<string, unknown>) => {
      setQueueing(true);
      const res = await send('/api/call-trial', 'POST', body);
      setQueueing(false);
      if (!res?.ok || !Array.isArray(res.body?.rows)) {
        toast.error(t(res?.body?.code === 'full' ? 'full' : 'queueFailed'));
        return false;
      }
      const rows = res.body.rows as TrialRow[];
      change(() => ({ rows }));
      return true;
    },
    [change, t]
  );

  const start = async (body: Record<string, unknown>) => {
    if (await queue(body)) await go();
  };

  if (!data)
    return problem ? (
      <div className="border-destructive/30 bg-destructive-soft text-destructive flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm">
        <span role="alert">
          {t(problem === 'load' ? 'loadFailed' : 'notMigrated')}
        </span>
        {problem === 'load' && (
          <Button
            type="button"
            variant="outline"
            onClick={() => void readOverview().then(show)}
          >
            {t('retry')}
          </Button>
        )}
      </div>
    ) : (
      <Skeleton className="h-[280px] w-full rounded-xl" />
    );

  const open = data.rows.find((r) => r.callId === openId) ?? null;
  return (
    <div className="min-w-0 space-y-6">
      <div className="border-border bg-card text-muted-foreground flex gap-3 rounded-xl border px-4 py-3 text-sm">
        <Info className="text-info mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p>{t('intro')}</p>
          <p>{t('introPrivacy')}</p>
        </div>
      </div>
      <KeyCard
        state={data.key}
        onChange={(key) => {
          change(() => ({ key }));
          // What stopped the last run may have been the key.
          setEnd(null);
        }}
      />
      <PickCard
        data={data}
        running={run !== 'idle'}
        starting={queueing}
        onStart={(users, each) => void start({ action: 'start', users, each })}
      />
      <RunCard
        totals={trialTotals(data.rows)}
        run={run}
        end={end}
        keySaved={data.key.saved}
        onContinue={() => void go()}
        onPause={() => {
          trial.pause();
          setRun('pausing');
        }}
        onClear={() =>
          void queue({ action: 'clear' }).then((ok) => ok && setEnd(null))
        }
      />
      {data.rows.length === 0 ? (
        <EmptyState title={t('empty.title')} hint={t('empty.hint')} />
      ) : (
        <TrialResults
          data={data}
          retrying={run !== 'idle' || queueing}
          onRetry={() => void start({ action: 'retry' })}
          onOpen={setOpenId}
        />
      )}
      {open && (
        <CallSheet
          key={open.callId}
          row={open}
          person={data.people.find((p) => p.id === open.userId)?.name ?? ''}
          onClose={() => setOpenId(null)}
          onVerdict={(callId, verdict) =>
            change((was) => ({
              rows: was.rows.map((r) =>
                r.callId === callId ? { ...r, verdict } : r
              ),
            }))
          }
        />
      )}
    </div>
  );
}
