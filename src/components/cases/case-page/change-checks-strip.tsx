'use client';

import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ChevronDown, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';

import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import { Button } from '@/components/ui/button';
import {
  parseChangeChecks,
  type ChangeChecksView,
  type FindingView,
} from '@/lib/change-checks/view';

import { useCaseRefreshKey } from './tab-kit';

/** checklist doc key → its label, from the case's own checklist. */
function docLabels(json: unknown): Map<string, string> {
  const labels = new Map<string, string>();
  const items =
    json && typeof json === 'object' && 'items' in json
      ? (json as { items: unknown }).items
      : null;
  for (const it of Array.isArray(items) ? items : []) {
    const r = it as { docKey?: unknown; label?: unknown };
    if (typeof r?.docKey === 'string' && typeof r.label === 'string' && r.label)
      labels.set(r.docKey, r.label);
  }
  return labels;
}

const namesDocs = (f: FindingView) => f.docKeys.length > 0 || !!f.docKey;

/**
 * A day for display, '—' for none. A date-only value (YYYY-MM-DD, such as
 * a document's expiry) is a calendar day, not an instant: it is formatted
 * in UTC, or west of UTC it would show the day before.
 */
export function formatDay(locale: string, value: string | null): string {
  if (!value) return '—';
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(dateOnly ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    ...(dateOnly ? { timeZone: 'UTC' } : {}),
  }).format(d);
}

/**
 * The case's change-check findings (427): what a rule check found wrong
 * with a change, who made it and who checks it, with Dismiss for those
 * the database lets dismiss (`canDismiss` is only a hint). Renders
 * nothing until there is a finding, so most cases show no change. Doc
 * keys are named by the case checklist's labels, read only when a
 * finding names one. No customer text: findings hold none.
 */
export function ChangeChecksStrip({ caseId }: { caseId: string }) {
  const t = useTranslations('ChangeChecks');
  const locale = useLocale();
  const { nameOf } = useWorkspaceMembers();
  const refreshKey = useCaseRefreshKey();
  const [view, setView] = useState<ChangeChecksView | null>(null);
  const [labels, setLabels] = useState<Map<string, string>>(new Map());
  const [showClosed, setShowClosed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const base = `/api/cases/${encodeURIComponent(caseId)}`;

  useEffect(() => {
    let current = true;
    (async () => {
      try {
        const res = await fetch(`${base}/change-checks`, { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        const next = parseChangeChecks(await res.json());
        if (!next) throw new Error('unreadable');
        if (current) setView(next);
        if ([...next.open, ...next.closed].some(namesDocs)) {
          const docs = await fetch(`${base}/documents`, { cache: 'no-store' });
          if (docs.ok && current) setLabels(docLabels(await docs.json()));
        }
      } catch {
        // The strip is an aid: a failed read keeps what is shown (or nothing).
      }
    })();
    return () => {
      current = false;
    };
  }, [base, refreshKey, round]);

  const dismiss = useCallback(
    async (id: string) => {
      setBusy(id);
      try {
        const res = await fetch(
          `${base}/change-checks/${encodeURIComponent(id)}/dismiss`,
          { method: 'POST' }
        );
        if (!res.ok)
          toast.error(
            res.status === 403
              ? t('strip.dismissRefused')
              : res.status === 409
                ? t('strip.alreadyResolved')
                : t('strip.dismissFailed')
          );
      } catch {
        toast.error(t('strip.dismissFailed'));
      } finally {
        setBusy(null);
        setRound((r) => r + 1);
      }
    },
    [base, t]
  );

  if (!view || (view.open.length === 0 && view.closed.length === 0))
    return null;

  const when = (iso: string | null) =>
    iso && !Number.isNaN(new Date(iso).getTime())
      ? new Intl.DateTimeFormat(locale, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(new Date(iso))
      : '—';
  const day = (value: string | null) => formatDay(locale, value);
  const who = (id: string | null) =>
    id ? (nameOf(id) ?? t('strip.someone')) : t('strip.system');
  const doc = (key: string | null) =>
    key ? (labels.get(key) ?? key) : t('strip.aDocument');

  const problem = (f: FindingView): string => {
    const stage = f.toStage ?? t('strip.aLaterStage');
    switch (f.checkKey) {
      case 'case_stage_docs_missing':
        return t('strip.problem.case_stage_docs_missing', {
          stage,
          count: f.docCount ?? f.docKeys.length,
        });
      case 'case_final_open_tasks':
        return t('strip.problem.case_final_open_tasks', {
          stage,
          count: f.taskCount ?? 0,
        });
      case 'case_file_wrong_contact':
        return t('strip.problem.case_file_wrong_contact', {
          doc: doc(f.docKey),
        });
      case 'case_file_expired_passed':
        return t('strip.problem.case_file_expired_passed', {
          doc: doc(f.docKey),
          expires: day(f.expiresOn),
          passed: day(f.passedAt),
        });
      default: {
        const never: never = f.checkKey;
        return String(never);
      }
    }
  };

  const item = (f: FindingView, closed: boolean) => (
    <li key={f.id} className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <span className="min-w-0 font-medium break-words">
          {t(`settings.checks.${f.checkKey}.label`)}
        </span>
        {!closed && f.canDismiss && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null}
            onClick={() => void dismiss(f.id)}
          >
            {t('strip.dismiss')}
          </Button>
        )}
      </div>
      <span className="break-words">{problem(f)}</span>
      {f.checkKey === 'case_stage_docs_missing' && f.docKeys.length > 0 && (
        <span className="text-muted-foreground text-xs break-words">
          {t('strip.missingList', {
            list: f.docKeys.map(doc).join(t('strip.listSeparator')),
            more: Math.max(0, (f.docCount ?? 0) - f.docKeys.length),
          })}
        </span>
      )}
      <span className="text-muted-foreground text-xs">
        {t('strip.madeBy', {
          who: who(f.makerUserId),
          when: when(f.createdAt),
        })}
        {' · '}
        {f.checkerUserId
          ? t('strip.checkedBy', { who: who(f.checkerUserId) })
          : t('strip.noChecker')}
        {f.viaAgent && ` · ${t('strip.viaAgent')}`}
      </span>
      {closed && (
        <span className="text-muted-foreground text-xs">
          {f.status === 'dismissed'
            ? t('strip.dismissedBy', {
                who: who(f.dismissedBy),
                when: when(f.resolvedAt),
              })
            : t('strip.resolvedAt', { when: when(f.resolvedAt) })}
        </span>
      )}
    </li>
  );

  return (
    <section
      className={
        view.open.length > 0
          ? 'border-warning/40 bg-warning-soft space-y-2 rounded-lg border p-3 text-sm'
          : 'bg-card space-y-2 rounded-lg border p-3 text-sm'
      }
    >
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <ShieldAlert
          className={
            view.open.length > 0
              ? 'text-warning size-4 shrink-0'
              : 'text-muted-foreground size-4 shrink-0'
          }
          aria-hidden
        />
        {t('strip.title')}
      </h2>
      {view.open.length > 0 && (
        <>
          <p className="text-muted-foreground text-xs">{t('strip.hint')}</p>
          <ul className="bg-card-2 divide-y rounded-md border px-3 py-2">
            {view.open.map((f) => item(f, false))}
          </ul>
        </>
      )}
      {view.closed.length > 0 && (
        <>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={showClosed}
            onClick={() => setShowClosed((s) => !s)}
          >
            <ChevronDown
              className={showClosed ? 'size-4 rotate-180' : 'size-4'}
              aria-hidden
            />
            {showClosed
              ? t('strip.hideClosed')
              : t('strip.showClosed', { count: view.closed.length })}
          </Button>
          {showClosed && (
            <ul className="bg-card-2 divide-y rounded-md border px-3 py-2">
              {view.closed.map((f) => item(f, true))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
