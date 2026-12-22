'use client';

import { useCallback, useEffect, useState, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { Broadcast } from '@/types';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Radio, Plus, PenLine, Trash2 } from 'lucide-react';
import { EmptyState } from '@/components/dashboard/empty-state';
import { ErrorState } from '@/components/dashboard/error-state';
import { LoadingState } from '@/components/dashboard/loading-state';
import { toast } from 'sonner';
import { useCan } from '@/hooks/use-can';
import { GatedButton } from '@/components/ui/gated-button';
import { getBroadcastStatus } from '@/lib/broadcast-status';
import { BroadcastsTabs } from '@/components/broadcasts/broadcasts-tabs';
import { embeddedDraftVersion } from '@/lib/broadcasts/draft-state';
import { useTranslations } from 'next-intl';
import { useFailureWords } from '@/hooks/use-failure-words';

/**
 * Poll cadence while any broadcast is sending. Kept modest so we don't
 * beat on Supabase — the aggregate trigger in migration 003 keeps
 * counts consistent; we just need to surface the freshest snapshot.
 */
const POLL_INTERVAL_MS = 5_000;

/** Only what the list renders — `select('*')` also shipped every
 *  campaign's template variables and audience filter, on every poll. */
const LIST_COLUMNS =
  'id, name, template_name, status, total_recipients, delivered_count, read_count, created_at, draft:broadcast_drafts(v:state->v)';
type BroadcastListRow = Pick<
  Broadcast,
  | 'id'
  | 'name'
  | 'template_name'
  | 'status'
  | 'total_recipients'
  | 'delivered_count'
  | 'read_count'
  | 'created_at'
> & {
  /** `broadcast_drafts.state->v` (migration 256): set when the draft can
   *  be reopened. Admin-only by RLS, so null for everyone else. */
  draft_version?: number | null;
};

/** The raw row: the draft embed before `embeddedDraftVersion` reads it. */
type BroadcastListQueryRow = Omit<BroadcastListRow, 'draft_version'> & {
  draft?: unknown;
};

function percent(numerator: number, denominator: number): number {
  if (!denominator) return 0;
  return Math.round((numerator / denominator) * 100);
}

function RateCell({
  value,
  total,
  color,
}: {
  value: number;
  total: number;
  /** Tailwind bg class for the fill, e.g. "bg-primary" */
  color: string;
}) {
  const pct = percent(value, total);
  return (
    <div className="flex items-center gap-2">
      <span className="text-muted-foreground w-10 text-end text-xs tabular-nums">
        {pct}%
      </span>
      <div className="bg-muted h-1.5 w-20 overflow-hidden rounded-full">
        <div
          className={`h-1.5 rounded-full ${color}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export default function BroadcastsPage() {
  const router = useRouter();
  const t = useTranslations('Broadcasts.page');
  const tStatus = useTranslations('Broadcasts.status');
  const failureWords = useFailureWords();
  const canCreate = useCan('send-messages');
  const [broadcasts, setBroadcasts] = useState<BroadcastListRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Used to kick off polling only while something is actively sending.
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchBroadcasts = useCallback(async () => {
    try {
      const supabase = createClient();
      const { data, error: fetchError } = await supabase
        .from('broadcasts')
        .select(LIST_COLUMNS)
        .order('created_at', { ascending: false });

      if (fetchError) throw fetchError;
      setBroadcasts(
        ((data ?? []) as unknown as BroadcastListQueryRow[]).map(
          ({ draft, ...row }) => ({
            ...row,
            draft_version: embeddedDraftVersion(draft),
          })
        )
      );
    } catch (err) {
      setError(failureWords(err, t('errorLoad')));
    } finally {
      setLoading(false);
    }
  }, [t, failureWords]);

  useEffect(() => {
    fetchBroadcasts();
  }, [fetchBroadcasts]);

  async function deleteDraft(id: string) {
    if (!window.confirm(t('draft.confirmDelete'))) return;
    const { error: delErr } = await createClient()
      .from('broadcasts')
      .delete()
      .eq('id', id)
      .eq('status', 'draft');
    if (delErr) {
      toast.error(t('draft.deleteFailed', { error: delErr.message }));
      return;
    }
    setBroadcasts((rows) => rows.filter((b) => b.id !== id));
    toast.success(t('draft.deleted'));
  }

  const anySending = useMemo(
    () => broadcasts.some((b) => b.status === 'sending'),
    [broadcasts]
  );

  useEffect(() => {
    function startPolling() {
      if (pollTimer.current) return;
      pollTimer.current = setInterval(fetchBroadcasts, POLL_INTERVAL_MS);
    }
    function stopPolling() {
      if (!pollTimer.current) return;
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }

    // Pause polling while the tab is hidden — keeps Supabase cold when
    // the user is away, and ensures a fresh fetch the moment they
    // refocus so they don't see stale data on return.
    function handleVisibilityChange() {
      if (!anySending) return;
      if (document.visibilityState === 'hidden') {
        stopPolling();
      } else {
        fetchBroadcasts();
        startPolling();
      }
    }

    if (anySending && document.visibilityState === 'visible') {
      startPolling();
    } else {
      stopPolling();
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [anySending, fetchBroadcasts]);

  if (loading) {
    return <LoadingState />;
  }

  if (error) {
    return (
      <ErrorState message={error} onRetry={() => window.location.reload()} />
    );
  }

  return (
    <div className="space-y-6">
      {/* Top indeterminate progress bar: only visible while a broadcast
          is mid-send. Pure CSS animation so no extra deps. */}
      {anySending && (
        <div
          role="progressbar"
          aria-label={t('inProgressAria')}
          className="broadcast-indeterminate bg-muted fixed inset-x-0 top-0 z-40 h-0.5 overflow-hidden"
        >
          <div className="broadcast-indeterminate-bar bg-primary h-0.5" />
          <style jsx>{`
            .broadcast-indeterminate-bar {
              width: 33%;
              transform: translateX(-100%);
              animation: broadcast-slide 1.6s cubic-bezier(0.4, 0, 0.2, 1)
                infinite;
            }
            @keyframes broadcast-slide {
              0% {
                transform: translateX(-100%);
              }
              100% {
                transform: translateX(400%);
              }
            }
          `}</style>
        </div>
      )}

      <BroadcastsTabs />

      <div className="flex items-center justify-between">
        <div>
          <p className="text-muted-foreground mt-1 text-sm">{t('subtitle')}</p>
        </div>
        <GatedButton
          canAct={canCreate}
          gateReason="create broadcasts"
          onClick={() => router.push('/broadcasts/new')}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          <Plus className="h-4 w-4" />
          {t('newBroadcast')}
        </GatedButton>
      </div>

      {broadcasts.length === 0 ? (
        <EmptyState
          icon={Radio}
          title={t('noBroadcastsYet')}
          hint={t('createFirst')}
          className="bg-card h-64 rounded-xl"
        >
          <GatedButton
            canAct={canCreate}
            gateReason="create broadcasts"
            onClick={() => router.push('/broadcasts/new')}
            className="bg-primary text-primary-foreground hover:bg-primary/90 mt-2"
          >
            <Plus className="h-4 w-4" />
            {t('newBroadcast')}
          </GatedButton>
        </EmptyState>
      ) : (
        <div className="border-border bg-card overflow-x-auto rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow className="border-border hover:bg-transparent">
                <TableHead className="text-muted-foreground">
                  {t('table.name')}
                </TableHead>
                <TableHead className="text-muted-foreground hidden md:table-cell">
                  {t('table.template')}
                </TableHead>
                <TableHead className="text-muted-foreground hidden text-end sm:table-cell">
                  {t('table.recipients')}
                </TableHead>
                <TableHead className="text-muted-foreground hidden lg:table-cell">
                  {t('table.delivery')}
                </TableHead>
                <TableHead className="text-muted-foreground hidden lg:table-cell">
                  {t('table.read')}
                </TableHead>
                <TableHead className="text-muted-foreground">
                  {t('table.status')}
                </TableHead>
                <TableHead className="text-muted-foreground hidden sm:table-cell">
                  {t('table.date')}
                </TableHead>
                <TableHead className="text-muted-foreground text-end">
                  <span className="sr-only">{t('table.actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {broadcasts.map((broadcast) => {
                const status = getBroadcastStatus(broadcast.status);
                return (
                  <TableRow
                    key={broadcast.id}
                    className="border-border hover:bg-muted/50 cursor-pointer"
                    onClick={() =>
                      router.push(
                        broadcast.status === 'draft' && broadcast.draft_version
                          ? `/broadcasts/new?draft=${broadcast.id}`
                          : `/broadcasts/${broadcast.id}`
                      )
                    }
                  >
                    <TableCell className="text-foreground font-medium">
                      {broadcast.name}
                    </TableCell>
                    <TableCell className="text-muted-foreground hidden md:table-cell">
                      {broadcast.template_name}
                    </TableCell>
                    <TableCell className="text-muted-foreground hidden text-end tabular-nums sm:table-cell">
                      {broadcast.total_recipients}
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">
                      <RateCell
                        value={broadcast.delivered_count}
                        total={broadcast.total_recipients}
                        color="bg-primary"
                      />
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">
                      <RateCell
                        value={broadcast.read_count}
                        total={broadcast.total_recipients}
                        color="bg-blue-500"
                      />
                    </TableCell>
                    <TableCell>
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium ${status.classes}`}
                      >
                        {status.pulse && (
                          <span className="relative flex h-1.5 w-1.5">
                            <span className="bg-warning absolute inline-flex h-full w-full animate-ping rounded-full opacity-75" />
                            <span className="bg-warning relative inline-flex h-1.5 w-1.5 rounded-full" />
                          </span>
                        )}
                        {tStatus(status.label)}
                      </span>
                    </TableCell>
                    <TableCell className="text-muted-foreground hidden sm:table-cell">
                      {new Date(broadcast.created_at).toLocaleDateString()}
                    </TableCell>
                    <TableCell className="text-end">
                      {broadcast.status === 'draft' && (
                        <div
                          className="flex justify-end gap-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {broadcast.draft_version ? (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                router.push(
                                  `/broadcasts/new?draft=${broadcast.id}`
                                )
                              }
                            >
                              <PenLine className="h-3.5 w-3.5" />
                              {t('draft.open')}
                            </Button>
                          ) : (
                            <span
                              className="text-muted-foreground self-center text-xs"
                              title={t('draft.oldHint')}
                            >
                              {t('draft.old')}
                            </span>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={t('draft.delete')}
                            onClick={() => deleteDraft(broadcast.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
