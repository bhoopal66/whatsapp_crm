'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  AlertTriangle,
  Check,
  Loader2,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import {
  askAssistant,
  AssistantRequestError,
  buildHistory,
  cleanQuestion,
  decidePending,
  resumeAssistant,
  type FailureKey,
  TOOL_LABEL_KEYS,
  type PanelMessage,
} from '@/lib/assist/panel/chat';
import { isRtlLocale } from '@/i18n/merge';
import { OPEN_ASSISTANT_EVENT } from '@/lib/command/events';

/**
 * The staff assistant (read-only): ask about a customer or a case, get
 * an answer from the same records the person can open. Opens from the
 * command bar ("Ask the assistant") and keeps the conversation in memory
 * only: it holds customer details, so nothing is written to storage and
 * "New chat" or a reload clears it.
 */
export function AssistantPanel() {
  const t = useTranslations('Assistant');
  // Only this panel is translated into Arabic: it reads right to left
  // while the rest of the page stays as it is.
  const dir = isRtlLocale(useLocale()) ? 'rtl' : 'ltr';
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<PanelMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const endRef = useRef<HTMLDivElement>(null);
  const inputId = useId();

  useEffect(() => {
    function onOpen(e: Event) {
      const q = (e as CustomEvent<{ question?: string }>).detail?.question;
      if (q) setDraft(q);
      setOpen(true);
    }
    window.addEventListener(OPEN_ASSISTANT_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ASSISTANT_EVENT, onOpen);
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages, busy]);

  const nextId = () => `m${++seq.current}`;

  const send = useCallback(
    async (raw: string, base: PanelMessage[]) => {
      const q = cleanQuestion(raw);
      if (!q || busy) return;
      const asked: PanelMessage = { id: nextId(), role: 'user', text: q };
      setMessages([...base, asked]);
      setDraft('');
      setBusy(true);
      try {
        const a = await askAssistant(
          (url, init) => fetch(url, init),
          q,
          buildHistory(base)
        );
        setMessages((m) => [
          ...m,
          {
            id: nextId(),
            role: 'assistant',
            text: a.answer,
            looked: a.looked,
            limited: a.limited,
            ...(a.pending
              ? { pending: { ...a.pending, state: 'waiting' as const } }
              : {}),
          },
        ]);
      } catch (err) {
        const key =
          err instanceof AssistantRequestError ? err.key : 'unavailable';
        // The failed question stays, marked, so Retry can send it again.
        setMessages([...base, { ...asked, failed: key }]);
      } finally {
        setBusy(false);
      }
    },
    [busy]
  );

  const setPending = (
    id: string,
    patch: Partial<NonNullable<PanelMessage['pending']>>
  ) =>
    setMessages((all) =>
      all.map((m) =>
        m.pending?.id === id ? { ...m, pending: { ...m.pending, ...patch } } : m
      )
    );

  // The person's own click is the confirmation: their session mints the
  // human origin on the server. Confirm, then run exactly that call.
  async function decide(m: PanelMessage, decision: 'confirm' | 'deny') {
    const p = m.pending;
    if (!p || p.state === 'working') return;
    const f = (url: string, init: RequestInit) => fetch(url, init);
    setPending(p.id, { state: 'working', failure: undefined });
    try {
      await decidePending(f, p, decision);
      if (decision === 'deny') {
        setPending(p.id, { state: 'cancelled' });
        return;
      }
      await resumeAssistant(f, p.id);
      setPending(p.id, { state: 'done' });
    } catch (err) {
      const failure: FailureKey =
        err instanceof AssistantRequestError ? err.key : 'unavailable';
      setPending(p.id, { state: 'failed', failure });
    }
  }

  function retry(m: PanelMessage) {
    const base = messages.slice(
      0,
      messages.findIndex((x) => x.id === m.id)
    );
    void send(m.text, base);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send(draft, messages);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        dir={dir}
        className="flex max-h-[85dvh] flex-col gap-3 sm:max-w-xl"
      >
        <div className="flex items-start justify-between gap-3 pr-8">
          <div className="min-w-0">
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="size-4 shrink-0" aria-hidden="true" />
              {t('title')}
            </DialogTitle>
            <DialogDescription className="mt-1 flex items-center gap-1.5 text-xs">
              <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
              {t('readOnly')}
            </DialogDescription>
          </div>
          {messages.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setMessages([]);
                setDraft('');
              }}
            >
              {t('newChat')}
            </Button>
          )}
        </div>

        <div
          role="log"
          aria-live="polite"
          aria-label={t('conversation')}
          className="border-border bg-card-2 min-h-40 flex-1 space-y-3 overflow-y-auto rounded-lg border p-3"
        >
          {messages.length === 0 && (
            <div className="text-muted-foreground space-y-2 text-sm">
              <p>{t('empty')}</p>
              <ul className="list-disc space-y-1 ps-5">
                {(['example1', 'example2', 'example3'] as const).map((k) => (
                  <li key={k}>
                    <button
                      type="button"
                      className="text-foreground text-start underline-offset-2 hover:underline"
                      onClick={() => setDraft(t(k))}
                    >
                      {t(k)}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {messages.map((m) => (
            <div
              key={m.id}
              className={
                m.role === 'user' ? 'flex justify-end' : 'flex justify-start'
              }
            >
              <div
                className={
                  m.role === 'user'
                    ? 'bg-primary text-primary-foreground max-w-[85%] rounded-xl px-3 py-2 text-sm whitespace-pre-wrap'
                    : 'bg-card border-border max-w-[90%] rounded-xl border px-3 py-2 text-sm whitespace-pre-wrap'
                }
              >
                <span className="sr-only">
                  {m.role === 'user' ? t('you') : t('assistant')}:{' '}
                </span>
                {m.text}
                {m.looked && m.looked.length > 0 && (
                  <p className="text-muted-foreground mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    <Search className="size-4 shrink-0" aria-hidden="true" />
                    <span>{t('lookedAt')}</span>
                    {m.looked.map((tool) => (
                      <span
                        key={tool}
                        className="border-border rounded-full border px-2 py-0.5"
                      >
                        {TOOL_LABEL_KEYS[tool]
                          ? t(TOOL_LABEL_KEYS[tool])
                          : tool}
                      </span>
                    ))}
                  </p>
                )}
                {m.limited && (
                  <p className="text-warning mt-2 flex items-center gap-1.5 text-xs">
                    <AlertTriangle
                      className="size-4 shrink-0"
                      aria-hidden="true"
                    />
                    {t('limited')}
                  </p>
                )}
                {m.pending && (
                  <div className="border-border bg-card-2 mt-2 space-y-2 rounded-lg border p-2">
                    <p className="flex items-center gap-1.5 text-xs font-medium">
                      <ShieldCheck
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      />
                      {t('pending.title')}
                    </p>
                    <pre
                      className="text-muted-foreground max-h-40 overflow-auto text-xs whitespace-pre-wrap"
                      dir="ltr"
                    >
                      {m.pending.prompt.split('\n').slice(0, -1).join('\n')}
                    </pre>
                    {(m.pending.state === 'waiting' ||
                      m.pending.state === 'working' ||
                      m.pending.state === 'failed') && (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          disabled={m.pending.state === 'working'}
                          onClick={() => void decide(m, 'confirm')}
                        >
                          {m.pending.state === 'working' ? (
                            <Loader2
                              className="size-4 animate-spin"
                              aria-hidden="true"
                            />
                          ) : (
                            <Check className="size-4" aria-hidden="true" />
                          )}
                          {t('pending.confirm')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={m.pending.state === 'working'}
                          onClick={() => void decide(m, 'deny')}
                        >
                          <X className="size-4" aria-hidden="true" />
                          {t('pending.cancel')}
                        </Button>
                      </div>
                    )}
                    {m.pending.state === 'done' && (
                      <p className="text-success flex items-center gap-1.5 text-xs font-medium">
                        <Check className="size-4 shrink-0" aria-hidden="true" />
                        {t('pending.done')}
                      </p>
                    )}
                    {m.pending.state === 'cancelled' && (
                      <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
                        <X className="size-4 shrink-0" aria-hidden="true" />
                        {t('pending.cancelled')}
                      </p>
                    )}
                    {m.pending.state === 'failed' && m.pending.failure && (
                      <p className="bg-destructive-soft text-destructive flex items-start gap-1.5 rounded-md px-2 py-1.5 text-xs">
                        <AlertTriangle
                          className="mt-0.5 size-4 shrink-0"
                          aria-hidden="true"
                        />
                        {t(`failed.${m.pending.failure}`)}
                      </p>
                    )}
                  </div>
                )}
                {m.failed && (
                  <div className="mt-2 space-y-2">
                    <p className="bg-destructive-soft text-destructive flex items-start gap-1.5 rounded-md px-2 py-1.5 text-xs">
                      <AlertTriangle
                        className="mt-0.5 size-4 shrink-0"
                        aria-hidden="true"
                      />
                      {t(`failed.${m.failed}`)}
                    </p>
                    {(m.failed === 'busy' || m.failed === 'unavailable') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => retry(m)}
                      >
                        <RotateCcw className="size-4" aria-hidden="true" />
                        {t('retry')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}
          {busy && (
            <p
              role="status"
              className="text-muted-foreground flex items-center gap-2 text-sm"
            >
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              {t('thinking')}
            </p>
          )}
          <div ref={endRef} />
        </div>

        <div className="flex items-end gap-2">
          <label htmlFor={inputId} className="sr-only">
            {t('inputLabel')}
          </label>
          <Textarea
            id={inputId}
            autoFocus
            rows={2}
            dir="auto"
            maxLength={2000}
            value={draft}
            disabled={busy}
            placeholder={t('placeholder')}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            className="max-h-32 min-h-12 flex-1"
          />
          <Button
            type="button"
            disabled={busy || !cleanQuestion(draft)}
            onClick={() => void send(draft, messages)}
          >
            <Send className="size-4" aria-hidden="true" />
            {t('send')}
          </Button>
        </div>
        <p className="text-muted-foreground text-xs">{t('privacy')}</p>
      </DialogContent>
    </Dialog>
  );
}
