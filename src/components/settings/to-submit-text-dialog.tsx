'use client';

/**
 * The wording of one To submit summary (migration 442): the workspace's
 * own text around the list of cases, or the built-in one, with a preview.
 * Saved by itself through staff_alert_to_submit_text_save, not with the
 * card's settings: new words count from the next summary, today's too.
 */
import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useAuth } from '@/hooks/use-auth';
import type { ToSubmitStep } from '@/lib/staff-alerts/to-submit';
import {
  TO_SUBMIT_PLACEHOLDERS,
  TO_SUBMIT_TEXT,
  TO_SUBMIT_TEXT_MAX,
  toSubmitMessages,
  toSubmitSample,
  toSubmitTextProblem,
} from '@/lib/staff-alerts/to-submit-message';
import { insertPlaceholder } from '@/lib/staff-alerts/view';
import { createClient } from '@/lib/supabase/client';

export function ToSubmitTextDialog({
  step,
  over,
  saved,
  onClose,
  onSaved,
}: {
  step: ToSubmitStep;
  /** The step's limit: hours for a coordinator, days for a chosen person. */
  over: number;
  /** The workspace's own wording; null: the built-in one. */
  saved: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('StaffAlerts.toSubmit');
  const tSend = useTranslations('StaffAlertsEditor.send');
  const { profile, accountId } = useAuth();
  const [text, setText] = useState(saved ?? TO_SUBMIT_TEXT[step]);
  const [busy, setBusy] = useState(false);
  const [now] = useState(() => new Date());
  const ref = useRef<HTMLTextAreaElement>(null);

  // A blank field is the built-in wording again.
  const own = text.trim() && text.trim() !== TO_SUBMIT_TEXT[step] ? text : null;
  const problem = toSubmitTextProblem(text);
  const preview = toSubmitMessages({
    accountId: accountId ?? '',
    step,
    over,
    fullName: profile?.full_name ?? null,
    cases: toSubmitSample(now),
    now,
    appUrl: window.location.origin,
    text,
  });

  const insert = (key: string) => {
    const el = ref.current;
    const start = el?.selectionStart ?? text.length;
    const next = insertPlaceholder(text, key, start, el?.selectionEnd ?? start);
    setText(next.text);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.caret, next.caret);
    });
  };

  const save = async () => {
    setBusy(true);
    const { error } = await createClient().rpc(
      'staff_alert_to_submit_text_save',
      { p_step: step, p_text: own }
    );
    setBusy(false);
    if (error) {
      toast.error(t('wording.saveFailed'));
      return;
    }
    toast.success(t('saved'));
    onSaved();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader className="shrink-0">
          <DialogTitle>{t(`wording.title.${step}`)}</DialogTitle>
          <DialogDescription>{t('wording.description')}</DialogDescription>
        </DialogHeader>

        <div className="-mx-1 min-h-0 flex-1 space-y-3 overflow-y-auto px-1">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="to-submit-text">{tSend('message')}</Label>
              <span
                dir="ltr"
                className="text-muted-foreground text-xs tabular-nums"
              >
                {tSend('counter', { n: text.length, max: TO_SUBMIT_TEXT_MAX })}
              </span>
            </div>
            <Textarea
              id="to-submit-text"
              ref={ref}
              rows={7}
              dir="auto"
              value={text}
              aria-invalid={!!problem}
              onChange={(e) => setText(e.target.value)}
            />
            {problem ? (
              <p className="text-destructive text-xs" role="alert">
                {t(`wording.problems.${problem.problem}`, {
                  max: TO_SUBMIT_TEXT_MAX,
                  token:
                    problem.problem === 'unknown'
                      ? `{${problem.placeholder}}`
                      : '{cases}',
                })}
              </p>
            ) : null}
          </div>

          <div
            role="group"
            aria-label={tSend('insert')}
            className="flex flex-wrap gap-1.5"
          >
            {TO_SUBMIT_PLACEHOLDERS.map((key) => (
              <Tooltip key={key}>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      dir="ltr"
                      className="font-mono"
                      onClick={() => insert(key)}
                    />
                  }
                >
                  {`{${key}}`}
                </TooltipTrigger>
                <TooltipContent>{t(`wording.hints.${key}`)}</TooltipContent>
              </Tooltip>
            ))}
          </div>

          <div className="space-y-1.5">
            <p className="text-sm font-medium">{tSend('preview')}</p>
            <div className="bg-card-2 space-y-2 rounded-lg p-3">
              {preview.map((part, i) => (
                <p
                  key={i}
                  dir="auto"
                  className="bg-wa-bubble-out max-w-md rounded-lg px-3 py-2 text-sm break-words whitespace-pre-wrap"
                >
                  <WhatsAppBold text={part.text} />
                </p>
              ))}
            </div>
            <p className="text-muted-foreground text-xs">
              {t('wording.previewHint')}
            </p>
          </div>
        </div>

        <DialogFooter className="shrink-0">
          <Button
            variant="ghost"
            className="sm:me-auto"
            disabled={busy || text === TO_SUBMIT_TEXT[step]}
            onClick={() => setText(TO_SUBMIT_TEXT[step])}
          >
            {t('wording.standard')}
          </Button>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            disabled={busy || !!problem || own === saved}
            onClick={() => void save()}
          >
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** `*words*` in bold, as WhatsApp shows them. */
function WhatsAppBold({ text }: { text: string }) {
  return text
    .split(/(\*[^*\n]+\*)/)
    .map((s, i) => (i % 2 ? <strong key={i}>{s.slice(1, -1)}</strong> : s));
}
