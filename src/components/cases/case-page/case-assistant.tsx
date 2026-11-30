'use client';

// ============================================================
// The case page's Assistant (lib/case-assist, docs/assistant-safety.md).
//
// A header button opens a side sheet (full width on a phone), shown to
// agents and up while the workspace has the assistant on (the inbox
// panel's switch, migration 343), and to owners and admins always, so
// they can switch it on from here. It:
//   - briefs the case and answers a question about it, from its facts
//     only (stage, documents, timers; never the chat, notes or names);
//   - suggests next steps as cards: a stage move or an internal note. A
//     card changes nothing until the person confirms it (the pending
//     action is confirmed, then run through the guarded router); Dismiss
//     denies it. Nothing here messages the customer.
// Cards left open when the sheet closes or the case changes are denied,
// so they do not hold the person's five open pending slots.
// ============================================================

import {
  ArrowRightLeft,
  Check,
  FileText,
  ListChecks,
  Loader2,
  PencilLine,
  NotebookPen,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { caseAssistErrorKey } from '@/lib/case-assist/client';
import type { CaseActionCard } from '@/lib/case-assist/router';
import {
  cardErrorKey,
  confirmPendingAction,
  dismissCard,
  reviseCard,
} from '@/lib/chat-assist/client';
import { CASE_ASSIST_NOTE_MAX } from '@/lib/case-assist/tools';
import { CHAT_ASSIST_QUESTION_MAX } from '@/lib/chat-assist/prompt';
import { cardsToRelease } from '@/lib/chat-assist/release';
import { cn } from '@/lib/utils';

interface Settings {
  enabled: boolean;
  canUse: boolean;
  canToggle: boolean;
}

type Card = CaseActionCard & { done?: 'confirmed' | 'dismissed' };
type PendingCaseCard = Extract<CaseActionCard, { status: 'pending' }>;

type Result =
  | { kind: 'text'; title: 'brief' | 'answer'; text: string }
  | { kind: 'cards'; cards: Card[] };

type Busy = null | 'brief' | 'ask' | 'suggest' | 'toggle';

/** Card errors with case wording; the rest read as the inbox panel's. */
const CASE_WORDED = new Set(['notFound', 'refused', 'changed', 'invalid']);

export function CaseAssistantButton({
  caseId,
  onChanged,
}: {
  caseId: string;
  /** Read the case again after a confirmed change. */
  onChanged: () => void;
}) {
  const t = useTranslations('CaseAssist');
  const tc = useTranslations('ChatAssist');
  const locale = useLocale();
  const switchId = useId();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState('');
  const [cardBusy, setCardBusy] = useState<string | null>(null);
  const caseRef = useRef(caseId);
  const resultRef = useRef<Result | null>(null);
  useEffect(() => {
    resultRef.current = result;
  }, [result]);
  // Read by releaseCards: a card being confirmed must not be denied.
  const cardBusyRef = useRef<string | null>(null);
  useEffect(() => {
    cardBusyRef.current = cardBusy;
  }, [cardBusy]);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/assist/chat/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((s: Settings | null) => {
        if (!cancelled && s) setSettings(s);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const releaseCards = useCallback(() => {
    const r = resultRef.current;
    if (r?.kind !== 'cards') return;
    for (const c of cardsToRelease(r.cards, cardBusyRef.current))
      if (c.status === 'pending') void dismissCard(c);
  }, []);

  useEffect(() => {
    caseRef.current = caseId;
    return () => {
      releaseCards();
      setResult(null);
      setError(null);
      setQuestion('');
      setBusy(null);
    };
  }, [caseId, releaseCards]);

  const onOpenChange = (next: boolean) => {
    if (!next) {
      releaseCards();
      setResult((r) => (r?.kind === 'cards' ? null : r));
    }
    setOpen(next);
  };

  if (!settings) return null;
  const usable = settings.enabled && settings.canUse;
  if (!usable && !settings.canToggle) return null;

  const ask = async (task: Exclude<Busy, null | 'toggle'>) => {
    if (busy) return;
    const kase = caseId;
    releaseCards();
    setBusy(task);
    setError(null);
    try {
      const res = await fetch(`/api/assist/case/${encodeURIComponent(kase)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task,
          locale,
          ...(task === 'ask' ? { question } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (caseRef.current !== kase) {
        if (Array.isArray(data.cards))
          for (const c of data.cards as CaseActionCard[])
            if (c.status === 'pending') void dismissCard(c);
        return;
      }
      if (!res.ok) {
        setResult(null);
        const key = caseAssistErrorKey(res.status, data.code);
        setError(
          key === 'notFound' ? t('errors.notFound') : tc(`errors.${key}`)
        );
        return;
      }
      if (task === 'suggest' && Array.isArray(data.cards))
        setResult({ kind: 'cards', cards: data.cards });
      else if (typeof data.text === 'string')
        setResult({
          kind: 'text',
          title: task === 'ask' ? 'answer' : 'brief',
          text: data.text.trim(),
        });
      else setError(tc('errors.failed'));
    } catch {
      if (caseRef.current === kase) setError(tc('errors.failed'));
    } finally {
      if (caseRef.current === kase) setBusy(null);
    }
  };

  const toggle = async (enabled: boolean) => {
    if (busy) return;
    setBusy('toggle');
    try {
      const res = await fetch('/api/assist/chat/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(tc('errors.toggle'));
        return;
      }
      setSettings((s) => (s ? { ...s, enabled: data.enabled === true } : s));
    } catch {
      toast.error(tc('errors.toggle'));
    } finally {
      setBusy(null);
    }
  };

  const markCard = (pendingId: string, done: 'confirmed' | 'dismissed') =>
    setResult((r) =>
      r?.kind === 'cards'
        ? {
            ...r,
            cards: r.cards.map((c) =>
              c.status === 'pending' && c.pendingId === pendingId
                ? { ...c, done }
                : c
            ),
          }
        : r
    );

  const errorText = (code: string) => {
    const key = cardErrorKey(code);
    return CASE_WORDED.has(key)
      ? t(`cardErrors.${key as 'notFound' | 'refused' | 'changed' | 'invalid'}`)
      : tc(`cardErrors.${key}`);
  };

  const onConfirm = async (card: PendingCaseCard) => {
    if (cardBusy) return;
    setCardBusy(card.pendingId);
    try {
      const out = await confirmPendingAction(
        `/api/assist/case/${encodeURIComponent(caseId)}/run`,
        card
      );
      if (out.ok) {
        markCard(card.pendingId, 'confirmed');
        toast.success(tc('cardDone'));
        onChanged();
      } else {
        markCard(card.pendingId, 'dismissed');
        toast.error(errorText(out.code));
      }
    } finally {
      setCardBusy(null);
    }
  };

  const onDismiss = (card: PendingCaseCard) => {
    markCard(card.pendingId, 'dismissed');
    void dismissCard(card);
  };

  // Edit before Confirm (a note's text): the held proposal is replaced by
  // the edited one, which is then confirmed as usual.
  const onEditConfirm = async (card: PendingCaseCard, text: string) => {
    if (cardBusy || card.view.kind !== 'note') return;
    setCardBusy(card.pendingId);
    let next: PendingCaseCard | null = null;
    try {
      const args = { ...(card.args as object), body: text };
      const out = await reviseCard(
        `/api/assist/case/${encodeURIComponent(caseId)}/revise`,
        card,
        args
      );
      if (!out.ok) {
        markCard(card.pendingId, 'dismissed');
        toast.error(errorText(out.code));
        return;
      }
      next = {
        ...card,
        pendingId: out.pendingId,
        nonce: out.nonce,
        args,
        view: { kind: 'note', body: text },
      };
      const replaced = next;
      setResult((r) =>
        r?.kind === 'cards'
          ? {
              ...r,
              cards: r.cards.map((c) =>
                c.status === 'pending' && c.pendingId === card.pendingId
                  ? replaced
                  : c
              ),
            }
          : r
      );
    } finally {
      setCardBusy(null);
    }
    if (next) await onConfirm(next);
  };

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => onOpenChange(true)}>
        <Sparkles className="size-4" aria-hidden />
        {t('open')}
      </Button>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="right"
          className="w-full gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-md"
        >
          <SheetHeader className="border-border border-b pe-12">
            <SheetTitle className="flex items-center gap-2">
              <Sparkles className="text-primary h-4 w-4" />
              {t('title')}
            </SheetTitle>
            <p className="text-foreground text-sm font-medium">
              {tc('colleague')}
            </p>
            <SheetDescription>{t('description')}</SheetDescription>
          </SheetHeader>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
            {settings.canToggle && (
              <div className="bg-card-2 flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm">
                <span>
                  <span id={`${switchId}-label`} className="font-medium">
                    {tc('switch.label')}
                  </span>
                  <span
                    id={`${switchId}-hint`}
                    className="text-muted-foreground block text-xs"
                  >
                    {tc('switch.hint')}
                  </span>
                </span>
                <Switch
                  aria-labelledby={`${switchId}-label`}
                  aria-describedby={`${switchId}-hint`}
                  checked={settings.enabled}
                  disabled={busy === 'toggle'}
                  onCheckedChange={(v) => void toggle(v)}
                />
              </div>
            )}

            {!usable ? (
              <p className="text-muted-foreground text-sm">{tc('offNotice')}</p>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <TaskButton
                    icon={FileText}
                    label={t('brief')}
                    busy={busy === 'brief'}
                    disabled={!!busy}
                    onClick={() => void ask('brief')}
                  />
                  <TaskButton
                    icon={ListChecks}
                    label={t('suggest')}
                    busy={busy === 'suggest'}
                    disabled={!!busy}
                    onClick={() => void ask('suggest')}
                  />
                </div>

                <form
                  className="flex items-end gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (question.trim()) void ask('ask');
                  }}
                >
                  <Textarea
                    value={question}
                    onChange={(e) =>
                      setQuestion(
                        e.target.value.slice(0, CHAT_ASSIST_QUESTION_MAX)
                      )
                    }
                    onKeyDown={(e) => {
                      if (
                        e.key === 'Enter' &&
                        !e.shiftKey &&
                        !e.nativeEvent.isComposing
                      ) {
                        e.preventDefault();
                        if (question.trim()) void ask('ask');
                      }
                    }}
                    placeholder={t('askPlaceholder')}
                    aria-label={t('askLabel')}
                    rows={2}
                    dir="auto"
                    className="min-h-0 resize-none"
                  />
                  <Button
                    type="submit"
                    size="icon"
                    disabled={!!busy || !question.trim()}
                    aria-label={t('askSend')}
                  >
                    {busy === 'ask' ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Send className="h-4 w-4 rtl:rotate-180" />
                    )}
                  </Button>
                </form>

                {error && (
                  <p className="bg-destructive-soft text-destructive rounded-lg px-3 py-2 text-sm">
                    {error}
                  </p>
                )}

                {result?.kind === 'text' && (
                  <section className="bg-card-2 rounded-lg p-3">
                    <h3 className="text-muted-foreground mb-1 text-xs font-medium">
                      {t(
                        result.title === 'answer' ? 'answerTitle' : 'briefTitle'
                      )}
                    </h3>
                    <p
                      dir="auto"
                      className="text-start text-sm whitespace-pre-wrap"
                    >
                      {result.text}
                    </p>
                  </section>
                )}

                {result?.kind === 'cards' && (
                  <section className="flex flex-col gap-2">
                    <h3 className="text-muted-foreground text-xs font-medium">
                      {t('cardsTitle')}
                    </h3>
                    {result.cards.length === 0 ? (
                      <p className="text-muted-foreground text-sm">
                        {t('noCards')}
                      </p>
                    ) : (
                      result.cards.map((c, i) => (
                        <CaseSuggestionCard
                          key={c.status === 'pending' ? c.pendingId : `u${i}`}
                          card={c}
                          busy={
                            c.status === 'pending' && cardBusy === c.pendingId
                          }
                          errorText={errorText}
                          onConfirm={onConfirm}
                          onDismiss={onDismiss}
                          onEditConfirm={onEditConfirm}
                        />
                      ))
                    )}
                    <p className="text-muted-foreground text-xs">
                      {t('noSend')}
                    </p>
                  </section>
                )}
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

function TaskButton({
  icon: Icon,
  label,
  busy,
  disabled,
  onClick,
}: {
  icon: typeof FileText;
  label: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={disabled}
      onClick={onClick}
      className="justify-start"
    >
      {busy ? (
        <Loader2 className="me-1.5 h-4 w-4 animate-spin" />
      ) : (
        <Icon className="me-1.5 h-4 w-4" />
      )}
      <span className="truncate">{label}</span>
    </Button>
  );
}

function CaseSuggestionCard({
  card,
  busy,
  errorText,
  onConfirm,
  onDismiss,
  onEditConfirm,
}: {
  card: Card;
  busy: boolean;
  errorText: (code: string) => string;
  onConfirm: (c: PendingCaseCard) => void;
  onDismiss: (c: PendingCaseCard) => void;
  onEditConfirm: (c: PendingCaseCard, text: string) => void;
}) {
  const t = useTranslations('CaseAssist');
  const tc = useTranslations('ChatAssist');
  const v = card.view;
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft?.trim() ?? '';
  const Icon = v.kind === 'stage' ? ArrowRightLeft : NotebookPen;
  const done = card.status === 'pending' ? card.done : undefined;
  return (
    <div
      className={cn(
        'border-border bg-card rounded-lg border p-3 text-sm',
        done && 'opacity-60'
      )}
    >
      <div className="flex items-start gap-2">
        <Icon className="text-primary mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <p dir="auto" className="text-start font-medium break-words">
            {v.kind === 'stage'
              ? t('cards.stage', { to: v.to })
              : t('cards.note')}
          </p>
          {v.kind === 'stage' && (
            <p className="text-muted-foreground mt-1 text-xs">
              {t('cards.stageFrom', { from: v.from })}
            </p>
          )}
          {v.kind === 'note' && (
            <p dir="auto" className="mt-1 text-start whitespace-pre-wrap">
              {v.body}
            </p>
          )}
          {card.why && (
            <p
              dir="auto"
              className="text-muted-foreground mt-1 text-start text-xs"
            >
              {card.why}
            </p>
          )}
        </div>
      </div>
      {draft !== null &&
        v.kind === 'note' &&
        card.status === 'pending' &&
        !card.done && (
          <Textarea
            value={draft}
            onChange={(e) =>
              setDraft(e.target.value.slice(0, CASE_ASSIST_NOTE_MAX))
            }
            aria-label={tc('editLabel')}
            rows={3}
            dir="auto"
            className="mt-2"
            autoFocus
          />
        )}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        {card.status === 'unavailable' ? (
          <span className="text-muted-foreground text-xs">
            {errorText(card.reason)}
          </span>
        ) : done ? (
          <span
            className={cn(
              'inline-flex items-center gap-1 text-xs',
              done === 'confirmed' ? 'text-success' : 'text-muted-foreground'
            )}
          >
            {done === 'confirmed' ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <X className="h-3.5 w-3.5" />
            )}
            {tc(done === 'confirmed' ? 'cardDone' : 'cardDismissed')}
          </span>
        ) : draft !== null && v.kind === 'note' ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setDraft(null)}
            >
              {tc('cancelEdit')}
            </Button>
            <Button
              size="sm"
              disabled={busy || !text || text === v.body}
              onClick={() => onEditConfirm(card, text)}
            >
              {busy ? (
                <Loader2 className="me-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Check className="me-1.5 h-4 w-4" />
              )}
              {tc('saveAndConfirm')}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onDismiss(card)}
            >
              {tc('dismiss')}
            </Button>
            {v.kind === 'note' && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setDraft(v.body)}
              >
                <PencilLine className="me-1.5 h-4 w-4" />
                {tc('edit')}
              </Button>
            )}
            <Button size="sm" disabled={busy} onClick={() => onConfirm(card)}>
              {busy ? (
                <Loader2 className="me-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Check className="me-1.5 h-4 w-4" />
              )}
              {tc('confirm')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
