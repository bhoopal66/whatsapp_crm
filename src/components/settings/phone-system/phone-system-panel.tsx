'use client';

// Settings → Phone system: the Yeastar P-Series connection, its numbers
// and extensions, and the recording rules (docs/yeastar.md). Admin+,
// like every /api/pbx route it calls; a team leader sees only the
// mandatory-outcome switch (migration 097).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Loader2, PlugZap } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import {
  PBX_AUTH_BACKOFF_MINUTES,
  baseUrlHost,
  YEASTAR_TOKENS_PER_APPLICATION,
  connectionRefreshDue,
  connectionState,
  eventLinkHealth,
  lastBackfillView,
  lastEventAgo,
  routedWorkspaceNames,
  type PbxConnectionView,
} from '@/lib/pbx/admin-ui';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { TranscriptsCard } from './transcripts-card';

import { SettingsPanelHead } from '../settings-panel-head';
import { ConnectionDialog } from './connection-dialog';
import { ServiceDetailsCard } from './service-details-card';
import { DOT, pbxFetch, type PbxResult } from './fetch';
import {
  OutcomeRuleCard,
  RecordingRulesCard,
  RoutesCard,
  type RouteView,
} from './phone-system-lists';

export function PhoneSystemPanel() {
  const t = useTranslations('Settings.phoneSystem');
  const { accountRole } = useAuth();
  if (accountRole && canEditSettings(accountRole)) return <AdminPanel />;
  return (
    <div className="space-y-6">
      <SettingsPanelHead title={t('title')} description={t('subtitle')} />
      <OutcomeRuleCard />
    </div>
  );
}

function AdminPanel() {
  const t = useTranslations('Settings.phoneSystem');
  const { workspaces } = useAuth();
  const [conn, setConn] = useState<PbxConnectionView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [routes, setRoutes] = useState<RouteView[]>([]);
  const [editing, setEditing] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [testing, setTesting] = useState(false);
  const [now, setNow] = useState(() => new Date());

  // Reads are numbered and only the newest counts: a poll that finishes
  // after a save or a newer read must not put an older connection back.
  const readSeq = useRef(0);
  const lastReadAt = useRef(0);

  const land = useCallback(
    (
      mine: number,
      quiet: boolean,
      res: PbxResult<{ connection: PbxConnectionView | null }>
    ) => {
      if (mine !== readSeq.current) return;
      // A failed poll keeps what is on screen and says nothing.
      if (!res.ok && quiet) return;
      if (res.ok) setConn(res.data.connection);
      else
        toast.error(t('loadFailed'), { description: res.error ?? undefined });
      setLoaded(true);
      setNow(new Date());
    },
    [t]
  );
  const read = useCallback(
    (quiet: boolean) => {
      const mine = ++readSeq.current;
      lastReadAt.current = Date.now();
      return pbxFetch<{ connection: PbxConnectionView | null }>(
        '/api/pbx/connection'
      ).then((res) => land(mine, quiet, res));
    },
    [land]
  );
  const loadConnection = useCallback(() => read(false), [read]);

  useEffect(() => {
    void read(false);
    return () => {
      readSeq.current += 1; // a read still in flight is dropped
    };
  }, [read]);

  useEffect(() => {
    // The Events card words its verdict from the last read, so an open tab
    // reads again about once a minute (connectionRefreshDue) and when it
    // comes back to the front. The connection form keeps its own draft,
    // but no read lands while it is open: it was opened against the
    // connection on screen.
    const poll = () => {
      if (
        connectionRefreshDue({
          lastReadAt: lastReadAt.current,
          now: Date.now(),
          visible: document.visibilityState === 'visible',
          formOpen: editing,
        })
      )
        void read(true);
    };
    // "last event 2 s ago" stays roughly true while the page is open.
    const tick = setInterval(() => {
      setNow(new Date());
      poll();
    }, 15_000);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      setNow(new Date());
      poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [editing, read]);

  const shared = useMemo(
    () => routedWorkspaceNames(routes, workspaces),
    [routes, workspaces]
  );

  const test = async () => {
    setTesting(true);
    const res = await pbxFetch<{ status: string; extensionCount?: number }>(
      '/api/pbx/connection/test',
      { method: 'POST' }
    );
    setTesting(false);
    if (res.ok) {
      if (res.data.status === 'connected')
        toast.success(
          t('test.connected', { count: res.data.extensionCount ?? 0 })
        );
      else
        toast.error(
          t(
            res.data.status === 'auth_failed'
              ? 'test.authFailed'
              : 'test.disconnected'
          )
        );
    } else if (res.status === 429) {
      toast.error(t('test.backoff', { minutes: PBX_AUTH_BACKOFF_MINUTES }));
    } else {
      toast.error(t(res.status === 404 ? 'test.noConnection' : 'test.failed'), {
        description: res.error ?? undefined,
      });
    }
    await loadConnection();
  };

  const { state, tone } = connectionState(conn);
  const ago = lastEventAgo(conn?.lastEventAt ?? null, now);
  const agoText = ago
    ? t('connection.lastEvent', ago)
    : t('connection.noEvents');
  const link = eventLinkHealth(conn?.lastEventAt ?? null, now);
  const backfill = conn
    ? lastBackfillView(conn.lastBackfillAt, conn.lastBackfill, now)
    : null;

  return (
    <div className="min-w-0 space-y-6">
      <SettingsPanelHead
        title={t('title')}
        description={
          shared.length
            ? t('subtitleShared', { names: shared.join(', ') })
            : t('subtitle')
        }
        action={
          <Button variant="outline" onClick={test} disabled={testing || !conn}>
            {testing ? <Loader2 className="animate-spin" /> : <PlugZap />}
            {t('testConnection')}
          </Button>
        }
      />

      {!loaded ? (
        <div className="bg-muted/50 h-32 animate-pulse rounded-xl" />
      ) : (
        <div className="grid gap-4 md:grid-cols-3">
          <StatusCard title={t('connection.title')}>
            <p className="flex items-center gap-2 font-medium">
              <span className={cn('size-2 shrink-0 rounded-full', DOT[tone])} />
              {state === 'connected'
                ? `${t('connection.connected')} · ${agoText}`
                : t(
                    state === 'auth_failed'
                      ? 'connection.authFailed'
                      : state === 'none'
                        ? 'connection.none'
                        : 'connection.notConnected'
                  )}
            </p>
            {conn ? (
              <>
                <p className="text-muted-foreground break-all">
                  {baseUrlHost(conn.baseUrl)}
                  {conn.firmware
                    ? ` · ${t('connection.firmware', { version: conn.firmware })}`
                    : ''}
                </p>
                <p className="text-muted-foreground">
                  {t('connection.clientId', {
                    last4: conn.clientIdLast4 ?? '',
                  })}
                </p>
                {conn.lastError && state !== 'connected' ? (
                  <p className="text-destructive break-words">
                    {conn.lastError}
                  </p>
                ) : null}
              </>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              className="mt-1 self-start"
              onClick={() => {
                setFormKey((k) => k + 1);
                setEditing(true);
              }}
            >
              {conn ? t('connection.edit') : t('connection.setUp')}
            </Button>
          </StatusCard>

          <StatusCard title={t('events.title')}>
            <p className="flex items-center gap-2 font-medium">
              <span
                className={cn('size-2 shrink-0 rounded-full', DOT[link.tone])}
              />
              {link.state === 'none'
                ? t('events.none')
                : t(link.state === 'live' ? 'events.live' : 'events.quiet', {
                    ago: agoText,
                  })}
            </p>
            {link.state !== 'none' && conn?.lastEventVia ? (
              <p className="text-muted-foreground">
                {t(
                  conn.lastEventVia === 'gateway'
                    ? 'events.viaGateway'
                    : 'events.viaWebhook'
                )}
              </p>
            ) : null}
            <p className="text-muted-foreground">
              {t('events.apiTokens', {
                held: conn?.apiTokensHeld ?? 0,
                limit: YEASTAR_TOKENS_PER_APPLICATION,
              })}
            </p>
            <p className="text-muted-foreground">
              {backfill
                ? t('events.backfill', {
                    ago: t('events.ago', backfill.ago),
                    count: backfill.added,
                    failed: backfill.failed,
                  })
                : t('events.backfillNever')}
            </p>
          </StatusCard>

          <StatusCard title={t('softphone.title')}>
            <p className="flex items-center gap-2 font-medium">
              <span
                className={cn(
                  'size-2 shrink-0 rounded-full',
                  DOT[conn?.hasSdkCredentials ? 'green' : 'muted']
                )}
              />
              {t(
                conn?.hasSdkCredentials
                  ? 'softphone.enabled'
                  : 'softphone.notConfigured'
              )}
            </p>
            <p className="text-muted-foreground">
              {t('softphone.usage', {
                used: conn?.softphoneUsers ?? 0,
                mapped: conn?.mappedExtensions ?? 0,
              })}
            </p>
          </StatusCard>
        </div>
      )}

      <RoutesCard connected={!!conn} onRoutes={setRoutes} />
      <ExtensionsLinkCard mapped={conn?.mappedExtensions ?? 0} />
      <RecordingRulesCard />
      <TranscriptsCard />
      <ServiceDetailsCard />

      <ConnectionDialog
        key={formKey}
        open={editing}
        onOpenChange={setEditing}
        connection={conn}
        onSaved={(next) => {
          readSeq.current += 1; // a read already in flight predates this save
          lastReadAt.current = Date.now();
          setConn(next);
          setNow(new Date());
        }}
      />
    </div>
  );
}

// The mapping itself lives on Settings → Phone extensions.
function ExtensionsLinkCard({ mapped }: { mapped: number }) {
  const t = useTranslations('Settings.phoneSystem.extensionsLink');
  return (
    <section className="border-border bg-card flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
      <div className="min-w-0">
        <h3 className="text-foreground text-base font-semibold">
          {t('title')}
        </h3>
        <p className="text-muted-foreground text-sm">
          {t('linked', { count: mapped })}
        </p>
      </div>
      <Link
        href="/settings?tab=phone-extensions"
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
      >
        {t('manage')}
      </Link>
    </section>
  );
}

function StatusCard({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="border-border bg-card flex min-w-0 flex-col gap-1.5 rounded-xl border p-4 text-sm">
      <h3 className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
        {title}
      </h3>
      {children}
    </section>
  );
}
