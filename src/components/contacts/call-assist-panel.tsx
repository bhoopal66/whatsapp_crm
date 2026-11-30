'use client';

// Under an open call transcript: the call Assistant (lib/call-assist).
// "Summarise" asks for a short summary and at most two follow-up tasks.
// A task is a card that creates nothing until the person confirms it
// (Edit changes its title first, as a fresh proposal); Dismiss, or
// leaving, denies it so it does not hold one of the person's open
// pending slots. Nothing here contacts the customer.

import {
  Check,
  ListChecks,
  Loader2,
  PencilLine,
  Sparkles,
  X,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CALL_TASK_TITLE_MAX } from '@/lib/call-assist/tools';
import type { CallTaskCard } from '@/lib/call-assist/router';
import {
  cardErrorKey,
  confirmPendingAction,
  dismissCard,
  reviseCard,
} from '@/lib/chat-assist/client';

type CardState = CallTaskCard & {
  state: 'open' | 'busy' | 'done' | 'dismissed';
  error?: string;
  editing?: string | null;
};

export function CallAssistPanel({ callId }: { callId: string }) {
  const t = useTranslations('CustomerTimeline.callAssist');
  const tc = useTranslations('ChatAssist');
  const locale = useLocale();
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const [cards, setCards] = useState<CardState[]>([]);
  const [error, setError] = useState<string | null>(null);
  const open = useRef<CardState[]>([]);
  useEffect(() => {
    open.current = cards;
  }, [cards]);

  // Leaving releases any card still waiting.
  useEffect(
    () => () => {
      for (const c of open.current)
        if (c.status === 'pending' && c.state === 'open') void dismissCard(c);
    },
    []
  );

  const update = (i: number, patch: Partial<CardState>) =>
    setCards((cs) =>
      cs.map((c, j) => (j === i ? ({ ...c, ...patch } as CardState) : c))
    );

  const ask = async () => {
    setBusy(true);
    setError(null);
    for (const c of cards)
      if (c.status === 'pending' && c.state === 'open') void dismissCard(c);
    try {
      const res = await fetch(
        `/api/assist/call/${encodeURIComponent(callId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ locale }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        summary?: string;
        cards?: CallTaskCard[];
        code?: string;
      };
      if (!res.ok) {
        setError(
          data.code === 'chat_assist_off'
            ? tc('errors.off')
            : data.code === 'chat_assist_role'
              ? t('notForRole')
              : data.code === 'ai_not_configured'
                ? tc('errors.noAi')
                : res.status === 429
                  ? tc('errors.busy')
                  : tc('errors.failed')
        );
        return;
      }
      setSummary(data.summary ?? '');
      setCards((data.cards ?? []).map((c) => ({ ...c, state: 'open' })));
    } catch {
      setError(tc('errors.failed'));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (i: number, card: CardState) => {
    if (card.status !== 'pending') return;
    update(i, { state: 'busy', error: undefined });
    const out = await confirmPendingAction(
      `/api/assist/call/${encodeURIComponent(callId)}/run`,
      card
    );
    update(
      i,
      out.ok
        ? { state: 'done' }
        : { state: 'open', error: tc(`cardErrors.${cardErrorKey(out.code)}`) }
    );
  };

  const saveEdit = async (i: number, card: CardState) => {
    if (card.status !== 'pending' || !card.editing?.trim()) return;
    update(i, { state: 'busy', error: undefined });
    const args = { ...card.args, title: card.editing.trim() };
    const revised = await reviseCard(
      `/api/assist/call/${encodeURIComponent(callId)}/revise`,
      card,
      args
    );
    if (!revised.ok) {
      update(i, {
        state: 'open',
        error: tc(`cardErrors.${cardErrorKey(revised.code)}`),
      });
      return;
    }
    const next = {
      ...card,
      args,
      pendingId: revised.pendingId,
      nonce: revised.nonce,
    };
    const out = await confirmPendingAction(
      `/api/assist/call/${encodeURIComponent(callId)}/run`,
      next
    );
    update(
      i,
      out.ok
        ? { ...next, state: 'done', editing: null }
        : {
            ...next,
            state: 'open',
            editing: null,
            error: tc(`cardErrors.${cardErrorKey(out.code)}`),
          }
    );
  };

  const dismiss = async (i: number, card: CardState) => {
    if (card.status === 'pending') await dismissCard(card);
    update(i, { state: 'dismissed' });
  };

  const due = (iso: string | null) =>
    iso
      ? new Intl.DateTimeFormat(locale, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(new Date(iso))
      : null;

  return (
    <div className="mt-2 space-y-2">
      <Button
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={() => void ask()}
      >
        {busy ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <Sparkles className="size-3.5" />
        )}
        {summary === null ? t('summarise') : t('again')}
      </Button>
      {error && <p className="text-destructive text-xs">{error}</p>}
      {summary !== null && (
        <div className="bg-card-2 space-y-2 rounded-md p-2">
          {summary && (
            <div>
              <p className="text-muted-foreground text-xs font-medium">
                {t('summaryTitle')}
              </p>
              <p className="text-sm" dir="auto">
                {summary}
              </p>
            </div>
          )}
          <p className="text-muted-foreground flex items-center gap-1 text-xs font-medium">
            <ListChecks className="size-3.5" aria-hidden />
            {t('tasksTitle')}
          </p>
          {cards.length === 0 && (
            <p className="text-muted-foreground text-xs">{t('noTasks')}</p>
          )}
          {cards.map((c, i) =>
            c.state === 'dismissed' ? null : (
              <div
                key={c.status === 'pending' ? c.pendingId : `u${i}`}
                className="bg-card rounded-md border p-2"
              >
                {c.editing != null ? (
                  <Input
                    value={c.editing}
                    maxLength={CALL_TASK_TITLE_MAX}
                    aria-label={tc('editLabel')}
                    onChange={(e) => update(i, { editing: e.target.value })}
                    className="h-8 text-sm"
                  />
                ) : (
                  <p className="text-sm font-medium" dir="auto">
                    {c.args.title}
                  </p>
                )}
                <p className="text-muted-foreground text-xs">
                  {[
                    due(c.args.dueAt)
                      ? t('due', { when: due(c.args.dueAt)! })
                      : t('noDue'),
                    c.why,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                {c.error && (
                  <p className="text-destructive mt-1 text-xs">{c.error}</p>
                )}
                {c.status === 'unavailable' ? (
                  <p className="text-muted-foreground mt-1 text-xs italic">
                    {t('unavailable')}
                  </p>
                ) : c.state === 'done' ? (
                  <p className="text-success mt-1 flex items-center gap-1 text-xs">
                    <Check className="size-3.5" aria-hidden />
                    {t('created')}
                  </p>
                ) : (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {c.editing != null ? (
                      <>
                        <Button
                          size="xs"
                          disabled={c.state === 'busy'}
                          onClick={() => void saveEdit(i, c)}
                        >
                          {tc('saveAndConfirm')}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => update(i, { editing: null })}
                        >
                          {t('cancel')}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          size="xs"
                          disabled={c.state === 'busy'}
                          onClick={() => void confirm(i, c)}
                        >
                          {c.state === 'busy' ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : (
                            <Check className="size-3.5" />
                          )}
                          {t('createTask')}
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={c.state === 'busy'}
                          onClick={() => update(i, { editing: c.args.title })}
                        >
                          <PencilLine className="size-3.5" />
                          {tc('edit')}
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={c.state === 'busy'}
                          onClick={() => void dismiss(i, c)}
                        >
                          <X className="size-3.5" />
                          {tc('dismiss')}
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )
          )}
          <p className="text-muted-foreground text-xs">{t('footnote')}</p>
        </div>
      )}
    </div>
  );
}
