'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { Loader2, RefreshCw, ServerOff } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { usePageVisible } from '@/hooks/use-page-visible';
import {
  applyResult,
  nextMembersAsk,
  nextPollDelay,
  type MembersAsk,
  type MonitorState,
  type PollResult,
} from '@/lib/server-monitor/poll';
import { numbersBehindMs } from '@/lib/server-monitor/format';
import type { ServerMonitorView } from '@/lib/server-monitor/view-types';
import type { AccountMember } from '@/types';

import { ServerMonitorFigures } from './server-monitor/monitor-figures';
import { SettingsPanelHead } from './settings-panel-head';

/**
 * What one request answered. The rules for what to do with it (when to
 * ask again, what stays on screen) are in `lib/server-monitor/poll.ts`.
 */
async function fetchMonitor(signal: AbortSignal): Promise<PollResult> {
  try {
    const res = await fetch('/api/server-monitor', {
      cache: 'no-store',
      signal,
    });
    if (res.ok) {
      const view = (await res.json()) as ServerMonitorView;
      return { kind: 'ready', view, receivedAt: Date.now() };
    }
    if (res.status === 401 || res.status === 403) {
      return { kind: 'unauthorized' };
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
  const [state, setState] = useState<MonitorState>({
    load: { kind: 'loading' },
    refreshFailed: false,
  });
  const [stopped, setStopped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [members, setMembers] = useState<AccountMember[]>([]);
  const { load, refreshFailed } = state;

  useEffect(() => {
    if (!visible || stopped) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      const next = await fetchMonitor(ctrl.signal);
      if (ctrl.signal.aborted) return;
      setBusy(false);
      setState((prev) => applyResult(prev, next));
      const delay = nextPollDelay(next);
      if (delay === null) {
        setStopped(true);
        return;
      }
      timer = setTimeout(run, delay);
    };
    void run();
    return () => {
      ctrl.abort();
      if (timer) clearTimeout(timer);
    };
  }, [visible, stopped, nonce]);

  // The member list only names the owner beside a personal number, so it is
  // read at most once per mount, and only after the monitor has answered
  // with such a number: a workspace where the page is off, or a caller who
  // is refused, causes no member read. A read that settled is never asked
  // again, however the answers come and go; only one aborted before it
  // settled (unmount, or a development remount) may be asked again.
  const needsMembers =
    load.kind === 'ready' &&
    (load.view.gateway?.numbers.some((n) => n.ownerUserId) ?? false);
  const membersAsked = useRef<MembersAsk>('idle');
  useEffect(() => {
    if (!needsMembers || membersAsked.current !== 'idle') return;
    membersAsked.current = nextMembersAsk(membersAsked.current, 'start');
    const ctrl = new AbortController();
    fetch('/api/account/members', { cache: 'no-store', signal: ctrl.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { members?: unknown } | null) => {
        const list = body?.members;
        if (Array.isArray(list)) {
          setMembers(list as AccountMember[]);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (ctrl.signal.aborted) return;
        membersAsked.current = nextMembersAsk(membersAsked.current, 'settled');
      });
    return () => {
      ctrl.abort();
      membersAsked.current = nextMembersAsk(membersAsked.current, 'aborted');
    };
  }, [needsMembers]);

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

  // Browser clock, like "Updated ...": never the server's `measuredAt`.
  const behindMs = load.kind === 'ready' ? numbersBehindMs(load.view) : null;
  const numbersBehind =
    load.kind === 'ready' && behindMs !== null
      ? { at: new Date(load.receivedAt - load.view.ageMs - behindMs), now }
      : null;

  const refresh = () => {
    setBusy(true);
    setStopped(false);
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
        <ServerMonitorFigures
          view={load.view}
          memberName={memberName}
          numbersBehind={numbersBehind}
        />
      )}
    </div>
  );
}
