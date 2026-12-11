'use client';

/**
 * "Check who would get it now" for a Staff alerts rule (migration 415):
 * POSTs the rule to /api/staff-alerts/preview when opened and lists the
 * people it covers. Nothing is sent.
 *
 * The props are the contract with the panel and the editor.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { previewStaffAlert } from '@/lib/staff-alerts/client';
import type {
  StaffAlertKind,
  StaffAlertPreviewPerson,
  StaffAlertPreviewResponse,
  StaffAlertRuleInput,
} from '@/lib/staff-alerts/types';
import {
  errorMessageKey,
  previewGroups,
  safeTimeZone,
  zonedTime,
} from '@/lib/staff-alerts/view';

export interface StaffAlertPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The rule as it is now (saved or a draft); null while closed. */
  input: StaffAlertRuleInput | null;
  /** The workspace clock (IANA). */
  timezone: string;
}

type Result =
  | { key: string; ok: true; data: StaffAlertPreviewResponse }
  | { key: string; ok: false; error: string };

export function StaffAlertPreviewDialog({
  open,
  onOpenChange,
  input,
  timezone,
}: StaffAlertPreviewDialogProps) {
  const t = useTranslations('StaffAlerts');
  // The request is keyed by the rule's content, so a parent that builds
  // a new object each render does not refetch, and an edited draft does.
  const requestKey = open && input ? JSON.stringify(input) : null;
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    if (!requestKey) return;
    let cancelled = false;
    void (async () => {
      const res = await previewStaffAlert(
        JSON.parse(requestKey) as StaffAlertRuleInput
      );
      if (cancelled) return;
      setResult(
        res.ok
          ? { key: requestKey, ok: true, data: res.data }
          : { key: requestKey, ok: false, error: res.error }
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [requestKey]);

  const current = result && result.key === requestKey ? result : null;
  const groups = useMemo(
    () => (current?.ok ? previewGroups(current.data.people) : null),
    [current]
  );
  const kind: StaffAlertKind = input?.kind ?? 'calls';

  let body: ReactNode;
  if (!current) {
    body = (
      <div className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
        <Loader2 className="size-4 animate-spin" />
        {t('preview.loading')}
      </div>
    );
  } else if (!current.ok) {
    const { key, detail } = errorMessageKey(current.error);
    body = (
      <div className="bg-destructive-soft text-destructive rounded-md px-3 py-2 text-sm">
        <p>{t(`errors.${key}` as 'errors.unknown')}</p>
        {detail ? (
          <p className="text-muted-foreground mt-1 text-xs">{detail}</p>
        ) : null}
      </div>
    );
  } else if (!groups || current.data.people.length === 0) {
    body = (
      <p className="text-muted-foreground py-6 text-sm">{t('preview.empty')}</p>
    );
  } else {
    const zone = safeTimeZone(current.data.timezone || timezone);
    body = (
      <div className="space-y-4">
        <p className="text-muted-foreground text-xs">
          {t('preview.asOf', { zone })}{' '}
          <span dir="ltr">{zonedTime(new Date(current.data.as_of), zone)}</span>
        </p>
        <PreviewGroup
          title={t('preview.groupSend', { n: groups.send.length })}
          people={groups.send}
          kind={kind}
        />
        <PreviewGroup
          title={t('preview.groupNoNumber', { n: groups.noNumber.length })}
          people={groups.noNumber}
          kind={kind}
        />
        <PreviewGroup
          title={t('preview.groupNotMatched', {
            n: groups.notMatched.length,
          })}
          people={groups.notMatched}
          kind={kind}
        />
      </div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-lg">
        <DialogHeader className="shrink-0">
          <DialogTitle>{t('preview.title')}</DialogTitle>
          <DialogDescription>{t('preview.nothingSent')}</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">{body}</div>
        <DialogFooter className="shrink-0">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('preview.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PreviewGroup({
  title,
  people,
  kind,
}: {
  title: string;
  people: StaffAlertPreviewPerson[];
  kind: StaffAlertKind;
}) {
  const t = useTranslations('StaffAlerts');
  const countText = (n: number) => {
    if (kind === 'crm') {
      return n > 0 ? t('preview.openedCrm') : t('preview.notOpenedCrm');
    }
    return kind === 'messages'
      ? t('preview.messagesCount', { n })
      : t('preview.callsCount', { n });
  };
  return (
    <section>
      <h3 className="text-foreground mb-1.5 text-sm font-medium">{title}</h3>
      {people.length === 0 ? (
        <p className="text-muted-foreground text-xs">{t('preview.nobody')}</p>
      ) : (
        <ul className="bg-card-2 divide-border divide-y rounded-md border">
          {people.map((p) => (
            <li
              key={p.user_id}
              className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm"
            >
              <span className="min-w-0 truncate">{p.full_name}</span>
              <span className="text-muted-foreground shrink-0 text-xs">
                {countText(p.observed)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
