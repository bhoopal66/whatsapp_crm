'use client';

/**
 * The words of an automatic message or banner: a text with placeholders
 * to insert, a preview, and the way back to the built-in words. Opened
 * from a card of Settings -> Staff alerts, which knows what it is for.
 */
import { useRef, useState, type ReactNode } from 'react';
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
import { insertPlaceholder } from '@/lib/staff-alerts/view';

export function WordingDialog({
  title,
  description,
  standard,
  saved,
  max,
  rows,
  placeholders,
  problem,
  preview,
  onSave,
  onClose,
}: {
  title: string;
  description: string;
  /** The built-in words. */
  standard: string;
  /** The workspace's own; null: the built-in ones. */
  saved: string | null;
  max: number;
  rows: number;
  /** What can stand in the text, and what each one becomes. */
  placeholders: ReadonlyArray<{ key: string; hint: string }>;
  /** Why a text cannot be saved, or null. */
  problem: (text: string) => string | null;
  preview: (text: string) => ReactNode;
  /** Saves own words, or null for the built-in ones; false: not saved. */
  onSave: (own: string | null) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useTranslations('StaffAlerts.toSubmit');
  const tSend = useTranslations('StaffAlertsEditor.send');
  const [text, setText] = useState(saved ?? standard);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  // A blank field is the built-in wording again.
  const own = text.trim() && text.trim() !== standard ? text : null;
  const wrong = problem(text);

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
    const ok = await onSave(own);
    setBusy(false);
    if (!ok) {
      toast.error(t('wording.saveFailed'));
      return;
    }
    toast.success(t('saved'));
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader className="shrink-0">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="-mx-1 min-h-0 flex-1 space-y-3 overflow-y-auto px-1">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="staff-alert-wording">{tSend('message')}</Label>
              <span
                dir="ltr"
                className="text-muted-foreground text-xs tabular-nums"
              >
                {tSend('counter', { n: text.length, max })}
              </span>
            </div>
            <Textarea
              id="staff-alert-wording"
              ref={ref}
              rows={rows}
              dir="auto"
              value={text}
              aria-invalid={!!wrong}
              onChange={(e) => setText(e.target.value)}
            />
            {wrong ? (
              <p className="text-destructive text-xs" role="alert">
                {wrong}
              </p>
            ) : null}
          </div>

          <div
            role="group"
            aria-label={tSend('insert')}
            className="flex flex-wrap gap-1.5"
          >
            {placeholders.map(({ key, hint }) => (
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
                <TooltipContent>{hint}</TooltipContent>
              </Tooltip>
            ))}
          </div>

          <div className="space-y-1.5">
            <p className="text-sm font-medium">{tSend('preview')}</p>
            {preview(text)}
          </div>
        </div>

        <DialogFooter className="shrink-0">
          <Button
            variant="ghost"
            className="sm:me-auto"
            disabled={busy || text === standard}
            onClick={() => setText(standard)}
          >
            {t('wording.standard')}
          </Button>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            disabled={busy || !!wrong || own === saved}
            onClick={() => void save()}
          >
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
