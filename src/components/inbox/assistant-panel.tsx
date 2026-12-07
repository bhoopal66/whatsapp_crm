'use client';

// ============================================================
// The chat's Assistant panel (migration 343, docs/ai-agent.md).
//
// A button in the chat header's actions opens a side sheet (full width
// on a phone). It is shown to agents and up while the workspace has the
// assistant on, and to owners and admins always, so they can switch it
// on from here. The panel:
//   - summarises the chat, answers a question about it;
//   - drafts a reply and hands it to the composer (`onUseDraft`): the
//     person edits and sends it themselves. Nothing here sends;
//   - "Reply or restart" reads where the chat stands: the answer when the
//     customer is waiting, a message that picks a quiet chat up again.
//     When Meta's 24-hour window is closed only a template can reach the
//     customer, so it points to the templates instead of the reply box;
//   - suggests actions as cards. A card changes nothing until the person
//     confirms it (lib/chat-assist/client.ts: the pending action is
//     confirmed, then run through the guarded router); Dismiss denies it.
// Cards left open when the panel closes or the chat changes are denied,
// so they do not hold the person's five open pending slots.
// ============================================================

import {
  Brain,
  Check,
  ClipboardList,
  FileText,
  Loader2,
  MessageSquareText,
  NotebookPen,
  PencilLine,
  RotateCcw,
  Send,
  Sparkles,
  Tag,
  UserPlus,
  X,
} from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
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
import {
  cardErrorKey,
  confirmCard,
  dismissCard,
  reviseCard,
  type PendingCard,
} from '@/lib/chat-assist/client';
import {
  rememberReplaceProblem,
  type ReplacePartial,
} from '@/lib/chat-assist/remember-replace';
import type { ActionCard } from '@/lib/chat-assist/router';
import { CHAT_ASSIST_QUESTION_MAX } from '@/lib/chat-assist/prompt';
import { quietDays, type ChatPulse } from '@/lib/chat-assist/restart';
import { cardsToRelease } from '@/lib/chat-assist/release';
import {
  CHAT_ASSIST_NOTE_MAX,
  CHAT_ASSIST_TASK_TITLE_MAX,
} from '@/lib/chat-assist/tools';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/** Round icon button in the thread header (as `thread-header.tsx`). */
const HEADER_ICON_BUTTON =
  'text-wa-icon hover:bg-wa-icon-hover inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors';

interface Settings {
  enabled: boolean;
  canUse: boolean;
  canToggle: boolean;
}

type Result =
  | { kind: 'text'; title: 'summary' | 'answer'; text: string }
  | { kind: 'draft'; text: string }
  | { kind: 'restart'; pulse: ChatPulse; text: string | null }
  | {
      kind: 'cards';
      cards: (ActionCard & {
        done?: 'confirmed' | 'dismissed';
        replacePartial?: ReplacePartial;
      })[];
    };

type Busy =
  null | 'summary' | 'draft' | 'ask' | 'suggest' | 'restart' | 'toggle';

export function AssistantPanelButton({
  conversationId,
  onUseDraft,
  freeTextBlocked = false,
  onOpenTemplates,
}: {
  conversationId: string;
  /** Puts the draft into this chat's reply box; never sends. */
  onUseDraft: (conversationId: string, text: string) => void;
  /** Meta's 24-hour window is closed: only a template reaches them. */
  freeTextBlocked?: boolean;
  onOpenTemplates?: () => void;
}) {
  const t = useTranslations('ChatAssist');
  const locale = useLocale();
  const switchId = useId();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState('');
  const [cardBusy, setCardBusy] = useState<string | null>(null);
  // The chat each answer belongs to: one landing after a switch is dropped.
  const chatRef = useRef(conversationId);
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

  /** Deny every card still open, so none keeps a pending slot. */
  const releaseCards = useCallback(() => {
    const r = resultRef.current;
    if (r?.kind !== 'cards') return;
    for (const c of cardsToRelease(r.cards, cardBusyRef.current))
      if (c.status === 'pending') void dismissCard(c);
  }, []);

  // A new chat starts clean; cards of the last one are released.
  useEffect(() => {
    chatRef.current = conversationId;
    return () => {
      releaseCards();
      setResult(null);
      setError(null);
      setQuestion('');
      setBusy(null);
    };
  }, [conversationId, releaseCards]);

  const onOpenChange = (next: boolean) => {
    if (!next) {
      releaseCards();
      setResult((r) => (r?.kind === 'cards' ? null : r));
    }
    setOpen(next);
  };

  const ask = async (task: Exclude<Busy, null | 'toggle'>, force = false) => {
    if (busy) return;
    const chat = conversationId;
    releaseCards();
    setBusy(task);
    setError(null);
    try {
      const res = await fetch(`/api/assist/chat/${encodeURIComponent(chat)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task,
          locale,
          ...(task === 'ask' ? { question } : {}),
          ...(force ? { force: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (chatRef.current !== chat) {
        // Another chat now: its cards were never shown, release them.
        if (Array.isArray(data.cards))
          for (const c of data.cards as ActionCard[])
            if (c.status === 'pending') void dismissCard(c);
        return;
      }
      if (!res.ok) {
        setResult(null);
        setError(
          data.code === 'chat_assist_off'
            ? t('errors.off')
            : data.code === 'ai_not_configured'
              ? t('errors.noAi')
              : data.code === 'no_messages'
                ? t('errors.noMessages')
                : data.code === 'personal_chat'
                  ? t('errors.personal')
                  : res.status === 429
                    ? t('errors.busy')
                    : t('errors.failed')
        );
        return;
      }
      if (task === 'restart' && data.pulse && typeof data.pulse === 'object')
        setResult({
          kind: 'restart',
          pulse: data.pulse as ChatPulse,
          text:
            typeof data.draft === 'string' && data.draft.trim()
              ? data.draft.trim()
              : null,
        });
      else if (task === 'draft' && typeof data.draft === 'string')
        setResult({ kind: 'draft', text: data.draft.trim() });
      else if (task === 'suggest' && Array.isArray(data.cards))
        setResult({ kind: 'cards', cards: data.cards });
      else if (typeof data.text === 'string')
        setResult({
          kind: 'text',
          title: task === 'ask' ? 'answer' : 'summary',
          text: data.text.trim(),
        });
      else setError(t('errors.failed'));
    } catch {
      if (chatRef.current === chat) setError(t('errors.failed'));
    } finally {
      if (chatRef.current === chat) setBusy(null);
    }
  };

  // "Gone quiet" on My worklist opens a chat with ?assist=restart: open
  // the panel and ask for the restart once, then drop the flag so a
  // reload or another chat does not ask again. Only while the Assistant
  // is on for this person; otherwise the chat simply opens.
  const askRef = useRef(ask);
  useEffect(() => {
    askRef.current = ask;
  });
  const searchParams = useSearchParams();
  const wantRestart =
    searchParams.get('assist') === 'restart' &&
    searchParams.get('c') === conversationId;
  const autoRanRef = useRef<string | null>(null);
  useEffect(() => {
    if (!wantRestart || !settings?.enabled || !settings.canUse) return;
    if (autoRanRef.current === conversationId) return;
    autoRanRef.current = conversationId;
    const url = new URL(window.location.href);
    url.searchParams.delete('assist');
    window.history.replaceState(window.history.state, '', url);
    queueMicrotask(() => {
      setOpen(true);
      void askRef.current('restart');
    });
  }, [wantRestart, settings, conversationId]);

  if (!settings) return null;
  const usable = settings.enabled && settings.canUse;
  if (!usable && !settings.canToggle) return null;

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
        toast.error(t('errors.toggle'));
        return;
      }
      setSettings((s) => (s ? { ...s, enabled: data.enabled === true } : s));
    } catch {
      toast.error(t('errors.toggle'));
    } finally {
      setBusy(null);
    }
  };

  const markCard = (
    pendingId: string,
    done: 'confirmed' | 'dismissed',
    replacePartial?: ReplacePartial
  ) =>
    setResult((r) =>
      r?.kind === 'cards'
        ? {
            ...r,
            cards: r.cards.map((c) =>
              c.status === 'pending' && c.pendingId === pendingId
                ? { ...c, done, ...(replacePartial ? { replacePartial } : {}) }
                : c
            ),
          }
        : r
    );

  const onConfirm = async (card: PendingCard) => {
    if (cardBusy) return;
    setCardBusy(card.pendingId);
    try {
      const out = await confirmCard(conversationId, card);
      if (out.ok) {
        markCard(
          card.pendingId,
          'confirmed',
          rememberReplaceProblem(card.view, out.result) ?? undefined
        );
        toast.success(t('cardDone'));
      } else {
        // Refused at either step: the action is spent or never ran.
        markCard(card.pendingId, 'dismissed');
        toast.error(t(`cardErrors.${cardErrorKey(out.code)}`));
      }
    } finally {
      setCardBusy(null);
    }
  };

  const onDismiss = (card: PendingCard) => {
    markCard(card.pendingId, 'dismissed');
    void dismissCard(card);
  };

  // Edit before Confirm: the held proposal is replaced by the edited one
  // (a new pending action), which is then confirmed as usual.
  const onEditConfirm = async (card: PendingCard, text: string) => {
    if (cardBusy) return;
    const edit = editOf(card);
    if (!edit) return;
    setCardBusy(card.pendingId);
    let next: PendingCard | null = null;
    try {
      const args = { ...(card.args as object), [edit.field]: text };
      const out = await reviseCard(
        `/api/assist/chat/${encodeURIComponent(conversationId)}/revise`,
        card,
        args
      );
      if (!out.ok) {
        markCard(card.pendingId, 'dismissed');
        toast.error(t(`cardErrors.${cardErrorKey(out.code)}`));
        return;
      }
      next = {
        ...card,
        pendingId: out.pendingId,
        nonce: out.nonce,
        args,
        view:
          card.view.kind === 'note'
            ? { ...card.view, body: text }
            : card.view.kind === 'task'
              ? { ...card.view, title: text }
              : card.view,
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
      <button
        type="button"
        onClick={() => onOpenChange(true)}
        aria-label={t('open')}
        title={t('open')}
        className={cn(HEADER_ICON_BUTTON, open && 'bg-wa-icon-hover')}
      >
        <Sparkles className="h-4 w-4" />
      </button>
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
              {t('colleague')}
            </p>
            <SheetDescription>{t('neverSends')}</SheetDescription>
          </SheetHeader>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
            {settings.canToggle && (
              // Not a <label>: a label forwards its click to the switch, so
              // one click on the switch itself toggled it twice (on, then
              // straight back off). The text names it through aria instead.
              <div className="bg-card-2 flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm">
                <span>
                  <span id={`${switchId}-label`} className="font-medium">
                    {t('switch.label')}
                  </span>
                  <span
                    id={`${switchId}-hint`}
                    className="text-muted-foreground block text-xs"
                  >
                    {t('switch.hint')}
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
              <p className="text-muted-foreground text-sm">{t('offNotice')}</p>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <ActionButton
                    icon={FileText}
                    label={t('summarise')}
                    busy={busy === 'summary'}
                    disabled={!!busy}
                    onClick={() => void ask('summary')}
                  />
                  <ActionButton
                    icon={PencilLine}
                    label={t('draft')}
                    busy={busy === 'draft'}
                    disabled={!!busy}
                    onClick={() => void ask('draft')}
                  />
                  <ActionButton
                    icon={ClipboardList}
                    label={t('suggest')}
                    busy={busy === 'suggest'}
                    disabled={!!busy}
                    onClick={() => void ask('suggest')}
                  />
                  <ActionButton
                    icon={RotateCcw}
                    label={t('restart.button')}
                    busy={busy === 'restart'}
                    disabled={!!busy}
                    onClick={() => void ask('restart')}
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
                        result.title === 'answer'
                          ? 'answerTitle'
                          : 'summaryTitle'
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

                {result?.kind === 'draft' && (
                  <section className="bg-card-2 flex flex-col gap-2 rounded-lg p-3">
                    <h3 className="text-muted-foreground text-xs font-medium">
                      {t('draftTitle')}
                    </h3>
                    <p
                      dir="auto"
                      className="text-start text-sm whitespace-pre-wrap"
                    >
                      {result.text}
                    </p>
                    <Button
                      size="sm"
                      className="self-start"
                      onClick={() => {
                        onUseDraft(conversationId, result.text);
                        setOpen(false);
                      }}
                    >
                      <MessageSquareText className="me-1.5 h-4 w-4" />
                      {t('useDraft')}
                    </Button>
                  </section>
                )}

                {result?.kind === 'restart' && (
                  <RestartResult
                    pulse={result.pulse}
                    text={result.text}
                    busy={busy === 'restart'}
                    freeTextBlocked={freeTextBlocked}
                    onForce={() => void ask('restart', true)}
                    onUse={(text) => {
                      onUseDraft(conversationId, text);
                      setOpen(false);
                    }}
                    onOpenTemplates={
                      onOpenTemplates
                        ? () => {
                            setOpen(false);
                            onOpenTemplates();
                          }
                        : undefined
                    }
                  />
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
                        <SuggestionCard
                          key={c.status === 'pending' ? c.pendingId : `u${i}`}
                          card={c}
                          busy={
                            c.status === 'pending' && cardBusy === c.pendingId
                          }
                          onConfirm={onConfirm}
                          onDismiss={onDismiss}
                          onEditConfirm={onEditConfirm}
                        />
                      ))
                    )}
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

/** Where the chat stands, and the message that moves it on. */
function RestartResult({
  pulse,
  text,
  busy,
  freeTextBlocked,
  onForce,
  onUse,
  onOpenTemplates,
}: {
  pulse: ChatPulse;
  text: string | null;
  busy: boolean;
  freeTextBlocked: boolean;
  onForce: () => void;
  onUse: (text: string) => void;
  onOpenTemplates?: () => void;
}) {
  const t = useTranslations('ChatAssist');
  const days = pulse.state === 'empty' ? 0 : quietDays(pulse.sinceMs);
  const state =
    pulse.state === 'empty'
      ? t('restart.empty')
      : pulse.state === 'waiting'
        ? t('restart.waiting')
        : pulse.state === 'quiet'
          ? pulse.customerEverWrote
            ? t('restart.quiet', { days })
            : t('restart.neverReplied', { days })
          : t('restart.active');
  return (
    <section className="bg-card-2 flex flex-col gap-2 rounded-lg p-3">
      <h3 className="text-muted-foreground text-xs font-medium">
        {t('restart.title')}
      </h3>
      <p className="text-sm font-medium">{state}</p>
      {text ? (
        <>
          <p dir="auto" className="text-start text-sm whitespace-pre-wrap">
            {text}
          </p>
          {freeTextBlocked ? (
            <>
              <p className="bg-warning-soft text-warning rounded-md px-2 py-1.5 text-xs">
                {t('restart.windowClosed')}
              </p>
              {onOpenTemplates && (
                <Button
                  size="sm"
                  className="self-start"
                  onClick={onOpenTemplates}
                >
                  <FileText className="me-1.5 h-4 w-4" />
                  {t('restart.openTemplates')}
                </Button>
              )}
            </>
          ) : (
            <Button
              size="sm"
              className="self-start"
              onClick={() => onUse(text)}
            >
              <MessageSquareText className="me-1.5 h-4 w-4" />
              {t('useDraft')}
            </Button>
          )}
        </>
      ) : pulse.state === 'active' ? (
        <Button
          size="sm"
          variant="outline"
          className="self-start"
          disabled={busy}
          onClick={onForce}
        >
          {busy && <Loader2 className="me-1.5 h-4 w-4 animate-spin" />}
          {t('restart.anyway')}
        </Button>
      ) : pulse.state !== 'empty' ? (
        <p className="text-muted-foreground text-sm">{t('restart.declined')}</p>
      ) : null}
    </section>
  );
}

function ActionButton({
  icon: Icon,
  label,
  busy,
  disabled,
  onClick,
  className,
}: {
  icon: typeof FileText;
  label: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
  className?: string;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={disabled}
      onClick={onClick}
      className={cn('justify-start', className)}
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

const CARD_ICON = {
  tag: Tag,
  task: ClipboardList,
  assign: UserPlus,
  note: NotebookPen,
  remember: Brain,
} as const;

/** The one text a person may change on a card, if any. */
function editOf(
  card: ActionCard
): { field: 'body' | 'title'; value: string; max: number } | null {
  const v = card.view;
  if (v.kind === 'note')
    return { field: 'body', value: v.body, max: CHAT_ASSIST_NOTE_MAX };
  if (v.kind === 'task')
    return { field: 'title', value: v.title, max: CHAT_ASSIST_TASK_TITLE_MAX };
  return null;
}

function SuggestionCard({
  card,
  busy,
  onConfirm,
  onDismiss,
  onEditConfirm,
}: {
  card: ActionCard & {
    done?: 'confirmed' | 'dismissed';
    replacePartial?: ReplacePartial;
  };
  busy: boolean;
  onConfirm: (c: PendingCard) => void;
  onDismiss: (c: PendingCard) => void;
  onEditConfirm: (c: PendingCard, text: string) => void;
}) {
  const t = useTranslations('ChatAssist');
  const tBrain = useTranslations('Brain');
  const format = useFormatter();
  const edit = editOf(card);
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft?.trim() ?? '';
  const v = card.view;
  const Icon = CARD_ICON[v.kind];
  const title =
    v.kind === 'tag'
      ? t('cards.tag', {
          tag: v.subTagName ? `${v.tagName} › ${v.subTagName}` : v.tagName,
        })
      : v.kind === 'task'
        ? t('cards.task', { title: v.title })
        : v.kind === 'assign'
          ? t('cards.assign', { name: v.memberName })
          : v.kind === 'note'
            ? t('cards.note')
            : t('cards.remember');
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
            {title}
          </p>
          {/* A tag set here runs the workspace's tag automations, as a
          person's own click does, and those may message the customer:
          the card says so before the person confirms. */}
          {v.kind === 'tag' && (
            <p className="text-muted-foreground mt-1 text-start text-xs">
              {t('cards.tagAutomations')}
            </p>
          )}
          {v.kind === 'note' && (
            <p dir="auto" className="mt-1 text-start whitespace-pre-wrap">
              {v.body}
            </p>
          )}
          {v.kind === 'remember' && (
            <p dir="auto" className="mt-1 text-start whitespace-pre-wrap">
              {v.text}
            </p>
          )}
          {v.kind === 'remember' && v.replaces && (
            <p dir="auto" className="mt-1 text-start text-xs">
              <span className="text-muted-foreground">
                {t('cards.replaces')}
              </span>{' '}
              <span className="text-muted-foreground line-through">
                {v.replaces.snippet}
              </span>
            </p>
          )}
          {v.kind === 'task' && v.dueAt && (
            <p className="text-muted-foreground mt-1 text-xs">
              {t('cards.due', {
                when: format.dateTime(new Date(v.dueAt), {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }),
              })}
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
        edit &&
        card.status === 'pending' &&
        !card.done &&
        (edit.field === 'body' ? (
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value.slice(0, edit.max))}
            aria-label={t('editLabel')}
            rows={3}
            dir="auto"
            className="mt-2"
            autoFocus
          />
        ) : (
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value.slice(0, edit.max))}
            aria-label={t('editLabel')}
            dir="auto"
            className="mt-2"
            autoFocus
          />
        ))}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        {card.status === 'unavailable' ? (
          <span className="text-muted-foreground text-xs">
            {t(`cardErrors.${cardErrorKey(card.reason)}`)}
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
            {t(done === 'confirmed' ? 'cardDone' : 'cardDismissed')}
          </span>
        ) : draft !== null && edit ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setDraft(null)}
            >
              {t('cancelEdit')}
            </Button>
            <Button
              size="sm"
              disabled={busy || !text || text === edit.value}
              onClick={() => onEditConfirm(card, text)}
            >
              {busy ? (
                <Loader2 className="me-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Check className="me-1.5 h-4 w-4" />
              )}
              {t('saveAndConfirm')}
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
              {t('dismiss')}
            </Button>
            {edit && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setDraft(edit.value)}
              >
                <PencilLine className="me-1.5 h-4 w-4" />
                {t('edit')}
              </Button>
            )}
            <Button size="sm" disabled={busy} onClick={() => onConfirm(card)}>
              {busy ? (
                <Loader2 className="me-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Check className="me-1.5 h-4 w-4" />
              )}
              {t('confirm')}
            </Button>
          </>
        )}
      </div>
      {done === 'confirmed' && card.replacePartial && (
        <p className="text-warning mt-1 text-sm">
          {t('cards.replacePartial')}
          {card.replacePartial.reason
            ? ` ${tBrain(`replaceErrors.${card.replacePartial.reason}`)}`
            : ''}
        </p>
      )}
    </div>
  );
}
