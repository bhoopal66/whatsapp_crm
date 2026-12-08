'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { Loader2, RefreshCw, ServerOff } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { usePageVisible } from '@/hooks/use-page-visible';
import type { ServerMonitorView } from '@/lib/server-monitor/view-types';
import type { AccountMember } from '@/types';

import { ServerMonitorFigures } from './server-monitor/monitor-figures';
import { SettingsPanelHead } from './settings-panel-head';

const POLL_MS = 15_000;
const NO_SNAPSHOT_POLL_MS = 30_000;

type Load =
  | { kind: 'loading' }
  | { kind: 'ready'; view: ServerMonitorView; receivedAt: number }
  | { kind: 'not_available' }
  | { kind: 'no_snapshot' }
  | { kind: 'failed' };

/**
 * What one request answered. `not_available` and `no_snapshot` replace
 * the figures; any other failure keeps the last good ones.
 */
async function fetchMonitor(signal: AbortSignal): Promise<Load> {
  try {
    const res = await fetch('/api/server-monitor', {
      cache: 'no-store',
      signal,
    });
    if (res.ok) {
      const view = (await res.json()) as ServerMonitorView;
      return { kind: 'ready', view, receivedAt: Date.now() };
    }
    const body = (await res.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    if (res.status === 404 && body?.error === 'not_available') {
      return { kind: 'not_available' };
    }
    if (res.status === 503 && body?.error === 'no_snapshot') {
      return { kind: 'no_snapshot' };
    }
    return { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
}

function Empty({ title, body }: { title: string; body: string }) {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-2 py-10 text-center">
        <ServerOff className="text-muted-foreground size-8" aria-hidden />
        <p className="font-medium">{title}</p>
        <p className="text-muted-foreground max-w-[56ch] text-sm">{body}</p>
      </CardContent>
    </Card>
  );
}

/**
 * Settings → Server monitor (admins; docs/server-monitor.md): the host's
 * CPU, memory and disks, each service, and each OpenWA number's browser,
 * as the collector service last wrote them. Read only: GET
 * /api/server-monitor every 15 s while the tab is visible.
 */
export function ServerMonitorPanel() {
  const t = useTranslations('Settings.serverMonitor');
  const format = useFormatter();
  const now = useNow({ updateInterval: 5_000 });
  const visible = usePageVisible();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [members, setMembers] = useState<AccountMember[]>([]);

  const stopped = load.kind === 'not_available';

  useEffect(() => {
    if (!visible || stopped) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      const next = await fetchMonitor(ctrl.signal);
      if (ctrl.signal.aborted) return;
      setBusy(false);
      if (next.kind === 'failed') {
        setLoad((prev) => (prev.kind === 'ready' ? prev : next));
        setRefreshFailed(true);
      } else {
        setLoad(next);
        setRefreshFailed(false);
      }
      if (next.kind === 'not_available') return;
      timer = setTimeout(
        run,
        next.kind === 'no_snapshot' ? NO_SNAPSHOT_POLL_MS : POLL_MS
      );
    };
    void run();
    return () => {
      ctrl.abort();
      if (timer) clearTimeout(timer);
    };
  }, [visible, stopped, nonce]);

  useEffect(() => {
    const ctrl = new AbortController();
    fetch('/api/account/members', { cache: 'no-store', signal: ctrl.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { members?: unknown } | null) => {
        const list = body?.members;
        if (Array.isArray(list)) {
          setMembers(list as AccountMember[]);
        }
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, []);

  const byId = useMemo(
    () => new Map(members.map((m) => [m.user_id, m])),
    [members]
  );
  const memberName = useCallback(
    (userId: string) => {
      const m = byId.get(userId);
      return m?.full_name || m?.email || t('unknownMember');
    },
    [byId, t]
  );

  const refresh = () => {
    setBusy(true);
    setNonce((n) => n + 1);
  };

  const action =
    load.kind === 'ready' ? (
      <div className="text-muted-foreground flex flex-wrap items-center gap-3 text-xs">
        {refreshFailed ? (
          <span className="text-warning">{t('refreshFailed')}</span>
        ) : null}
        <span>
          {t('updated', {
            ago: format.relativeTime(
              new Date(load.receivedAt - load.view.ageMs),
              now
            ),
          })}
        </span>
        <Button variant="outline" size="sm" onClick={refresh} disabled={busy}>
          {busy ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : (
            <RefreshCw aria-hidden />
          )}
          {t('refresh')}
        </Button>
      </div>
    ) : undefined;

  return (
    <div>
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
        action={action}
      />
      {load.kind === 'loading' ? (
        <div className="space-y-4" role="status" aria-label={t('loading')}>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="bg-muted h-28 animate-pulse rounded-xl" />
            ))}
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="bg-muted h-56 animate-pulse rounded-xl" />
            <div className="bg-muted h-56 animate-pulse rounded-xl" />
          </div>
        </div>
      ) : load.kind === 'not_available' ? (
        <Empty title={t('notAvailableTitle')} body={t('notAvailableBody')} />
      ) : load.kind === 'no_snapshot' ? (
        <Empty title={t('noSnapshotTitle')} body={t('noSnapshotBody')} />
      ) : load.kind === 'failed' ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
            <p className="font-medium">{t('loadFailedTitle')}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={refresh}
              disabled={busy}
            >
              {t('retry')}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <ServerMonitorFigures view={load.view} memberName={memberName} />
      )}
    </div>
  );
}
