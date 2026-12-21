'use client';

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { CircleAlert, CircleCheck, Loader2, RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import type { SchemaStatus } from '@/lib/db-schema/check';

import { SettingsPanelHead } from './settings-panel-head';

type Load =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'ready'; status: SchemaStatus };

/**
 * Settings -> Database (admins; docs/monitoring.md): whether the database
 * has every migration this build knows, and which files it is missing.
 * Read only: GET /api/database-status, again on Refresh.
 */
export function DatabaseStatusPanel() {
  const t = useTranslations('Settings.databaseStatus');
  const format = useFormatter();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);

  const ask = useCallback(async (fresh: boolean) => {
    setBusy(true);
    try {
      const res = await fetch(
        fresh ? '/api/database-status?fresh=1' : '/api/database-status',
        { cache: 'no-store' }
      );
      if (!res.ok) throw new Error(String(res.status));
      setLoad({ kind: 'ready', status: (await res.json()) as SchemaStatus });
    } catch {
      setLoad({ kind: 'failed' });
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void ask(false);
  }, [ask]);

  return (
    <div>
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void ask(true)}
            disabled={busy}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <RefreshCw className="size-4" aria-hidden />
            )}
            {t('refresh')}
          </Button>
        }
      />
      <Card>
        <CardContent className="space-y-3 py-5 text-sm">
          {load.kind === 'loading' ? (
            <p className="text-muted-foreground">{t('loading')}</p>
          ) : load.kind === 'failed' ? (
            <p className="text-destructive">{t('failed')}</p>
          ) : (
            <StatusBody
              status={load.status}
              t={t}
              when={format.dateTime(new Date(load.status.checkedAt), {
                dateStyle: 'medium',
                timeStyle: 'short',
              })}
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function StatusBody({
  status,
  t,
  when,
}: {
  status: SchemaStatus;
  t: ReturnType<typeof useTranslations<'Settings.databaseStatus'>>;
  when: string;
}) {
  const ok = status.state === 'ok';
  // Nothing was checked when the answer is an error or 462 is missing: no
  // advice to apply files and no count of checked files.
  const answered = status.state === 'ok' || status.state === 'behind';
  return (
    <>
      <p className="flex items-center gap-2 font-medium">
        {ok ? (
          <CircleCheck className="text-success size-5" aria-hidden />
        ) : (
          <CircleAlert className="text-destructive size-5" aria-hidden />
        )}
        {status.state === 'ok'
          ? t('ok')
          : status.state === 'behind'
            ? t('behind', { count: status.missing.length })
            : status.state === 'no_check'
              ? t('noCheck')
              : t('error')}
      </p>
      {ok && status.unchecked > 0 ? (
        <p className="text-muted-foreground">
          {t('okUnchecked', { count: status.unchecked })}
        </p>
      ) : null}
      {status.missing.length > 0 ? (
        <ul className="bg-card-2 max-h-64 overflow-auto rounded-md border px-3 py-2 font-mono text-xs">
          {status.missing.map((f) => (
            <li key={f} dir="ltr" className="text-start">
              {f}
            </li>
          ))}
        </ul>
      ) : null}
      {status.state === 'behind' ? (
        <p className="text-muted-foreground">{t('howToFix')}</p>
      ) : null}
      <p className="text-muted-foreground text-xs">
        {answered
          ? t('footer', {
              latest: status.latest,
              checked: status.checked,
              unchecked: status.unchecked,
              when,
            })
          : t('footerNoCount', { latest: status.latest, when })}
      </p>
    </>
  );
}
