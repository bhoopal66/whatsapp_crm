'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Info,
  Loader2,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { checkFailureKey } from '@/lib/case-files/view';
import {
  buildReadyCheck,
  filesSince,
  localToday,
  parseReady,
  type ReadyIssue,
  type ReadyVerdict,
} from '@/lib/cases/ready-check';
import { cn } from '@/lib/utils';

import { sendCaseRequest } from './case-dialogs';
import { TabStatus, useCaseResource, useWhen } from './tab-kit';

const VERDICT_TONE: Record<ReadyVerdict, string> = {
  ready: 'bg-success-soft text-success',
  attention: 'bg-warning-soft text-warning',
  not_ready: 'bg-destructive-soft text-destructive',
  no_spec: 'bg-muted text-muted-foreground',
};

const VERDICT_ICON = {
  ready: CheckCircle2,
  attention: AlertTriangle,
  not_ready: XCircle,
  no_spec: Info,
} as const;

/**
 * The "Ready check" button and panel on the Documents tab. Reads
 * GET /api/cases/[id]/ready (181's `case_file_ready`, the spec and the
 * files) and shows in plain words what is missing. The coordinator
 * sign-off only records a case note: nothing is sent, nothing moves.
 */
export function ReadyCheckSection({
  caseId,
  labelOf,
}: {
  caseId: string;
  labelOf: (docKey: string) => string;
}) {
  const t = useTranslations('CaseReady');
  const [open, setOpen] = useState(false);

  return (
    <section className="bg-card space-y-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{t('title')}</h2>
          <p className="text-muted-foreground text-xs">{t('hint')}</p>
        </div>
        <Button
          size="sm"
          variant="outline"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <ClipboardCheck className="size-4" />
          {open ? t('hide') : t('button')}
        </Button>
      </div>
      {open && <ReadyPanel caseId={caseId} labelOf={labelOf} />}
    </section>
  );
}

function ReadyPanel({
  caseId,
  labelOf,
}: {
  caseId: string;
  labelOf: (docKey: string) => string;
}) {
  const t = useTranslations('CaseReady');
  const tf = useTranslations('CaseFiles');
  const when = useWhen();
  const { data, failed, reload } = useCaseResource(
    `/api/cases/${caseId}/ready`,
    parseReady
  );
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const check = useMemo(
    () => (data ? buildReadyCheck(data.files, localToday()) : null),
    [data]
  );

  if (!data || !check)
    return (
      <TabStatus
        failed={failed}
        loading={t('loading')}
        error={t('loadFailed')}
        onRetry={() => void reload()}
      />
    );

  const Icon = VERDICT_ICON[check.verdict];
  const sqlReady = data.files.ready;
  const signOff = data.signOff;
  const signedAt = signOff ? when(signOff.at) : null;
  const added = signOff ? filesSince(data.files.files, signOff.at) : 0;
  const gate = !data.canSignOff
    ? t('gate.role')
    : !sqlReady
      ? t('gate.notReady')
      : undefined;

  const issueText = (i: ReadyIssue): string[] => {
    switch (i.kind) {
      case 'missing':
        return [t('issue.missing')];
      case 'checking':
        return [t('issue.checking')];
      case 'failed':
        return i.failures.length > 0
          ? i.failures.map((c) => tf(checkFailureKey(c)))
          : [t('issue.failed')];
      case 'expired':
        return [
          t('issue.expired', {
            date: i.expiresOn ?? '',
            days: Math.abs(i.daysLeft ?? 0),
          }),
        ];
      case 'short_validity':
        return [
          t('issue.short', {
            date: i.expiresOn ?? '',
            days: i.daysLeft ?? 0,
            min: i.minValidDays ?? 0,
          }),
        ];
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    await reload();
    setRefreshing(false);
  };

  const signOffNow = async () => {
    setBusy(true);
    const r = await sendCaseRequest(`/api/cases/${caseId}/ready`, 'POST');
    setBusy(false);
    if (!r.ok) {
      const code = (r.json as { code?: unknown } | null)?.code;
      toast.error(
        code === 'FILE_NOT_READY'
          ? t('errors.notReady')
          : code === 'CASE_CLOSED'
            ? t('errors.closed')
            : r.status === 403
              ? t('gate.role')
              : t('errors.generic')
      );
      void reload();
      return;
    }
    toast.success(t('signedToast'));
    void reload();
  };

  return (
    <div className="space-y-3">
      <div
        role="status"
        className={cn(
          'flex flex-wrap items-center gap-2 rounded-md px-3 py-2 text-sm font-medium',
          VERDICT_TONE[check.verdict]
        )}
      >
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        <span>{t(`verdict.${check.verdict}`)}</span>
      </div>

      {check.verdict !== 'no_spec' && (
        <p className="text-muted-foreground text-xs">
          {t('progress', { passed: check.passed, required: check.required })}
        </p>
      )}

      {check.issues.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{t('needsWork')}</h3>
          <ul className="divide-y rounded-md border">
            {check.issues.map((i) => (
              <li
                key={`${i.docKey}:${i.kind}`}
                className="space-y-0.5 px-3 py-2"
              >
                <p className="text-sm font-medium break-words">
                  {labelOf(i.docKey)}
                </p>
                {issueText(i).map((line, n) => (
                  <p key={n} className="text-muted-foreground text-xs">
                    {line}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-1 border-t pt-3">
        <h3 className="text-sm font-medium">{t('signOffTitle')}</h3>
        {signOff ? (
          <>
            <p className="text-sm">
              {t('signedBy', { name: signOff.name, when: signedAt ?? '' })}
            </p>
            <p className="text-muted-foreground flex items-center gap-1 text-xs">
              {!sqlReady ? (
                <>
                  <AlertTriangle
                    className="text-warning size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  {t('changed.notReady')}
                </>
              ) : added > 0 ? (
                <>
                  <AlertTriangle
                    className="text-warning size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  {t('changed.files', { count: added })}
                </>
              ) : (
                <>
                  <CheckCircle2
                    className="text-success size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  {t('changed.none')}
                </>
              )}
            </p>
          </>
        ) : (
          <p className="text-muted-foreground text-sm">{t('noSignOff')}</p>
        )}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <GatedButton
            size="sm"
            disabled={!data.canSignOff || !sqlReady || busy}
            title={gate}
            onClick={() => void signOffNow()}
          >
            {busy && <Loader2 className="size-4 animate-spin" />}
            {signOff ? t('signAgain') : t('signOff')}
          </GatedButton>
          <Button
            size="sm"
            variant="ghost"
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            <RefreshCw
              className={cn('size-4', refreshing && 'animate-spin')}
              aria-hidden="true"
            />
            {t('refresh')}
          </Button>
        </div>
        {gate && <p className="text-muted-foreground text-xs">{gate}</p>}
        <p className="text-muted-foreground text-xs">{t('note')}</p>
      </div>
    </div>
  );
}
