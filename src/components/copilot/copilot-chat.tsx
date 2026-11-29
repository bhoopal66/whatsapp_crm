'use client';

// ============================================================
// Reports → Copilot (docs/copilot.md): owners and admins ask questions
// about the workspace and the Copilot (the separate `copilot/` agent)
// answers from the public API, read-only. It remembers each person's
// own working context between conversations (Supermemory, per person),
// never customers' details.
//
// The page talks only to /api/copilot/*: the server mints the agent's
// token, and the session handle it returns is sealed to this person.
// The conversation lives in this component's memory only.
// ============================================================

import { Loader2, RotateCcw, Send, Sparkles, Wrench } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';

import { EmptyState } from '@/components/dashboard/empty-state';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  COPILOT_MESSAGE_MAX,
  emptyCopilotView,
  foldCopilotLine,
  splitNdjson,
  type CopilotView,
} from '@/lib/copilot/stream';
import { cn } from '@/lib/utils';

const STARTERS = ['waiting', 'stuck', 'today', 'memory'] as const;

/** "taamul__listContacts" → "listContacts". */
const toolName = (raw: string) => raw.replace(/^taamul__/, '');

export function CopilotChat() {
  const t = useTranslations('Copilot');
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [view, setView] = useState<CopilotView>(emptyCopilotView);
  const [handle, setHandle] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const viewRef = useRef(view);
  const streamRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let live = true;
    fetch('/api/copilot/message', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { configured: false }))
      .then((b: { configured?: boolean }) => {
        if (live) setConfigured(b.configured === true);
      })
      .catch(() => live && setConfigured(false));
    return () => {
      live = false;
      streamRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [view.messages.length, view.live, view.activity]);

  const apply = useCallback((lines: unknown[]) => {
    if (lines.length === 0) return;
    const next = lines.reduce<CopilotView>(foldCopilotLine, viewRef.current);
    viewRef.current = next;
    setView(next);
  }, []);

  /** Follows the session's stream, reconnecting when a lease ends. */
  const follow = useCallback(
    async (h: string, ctrl: AbortController) => {
      let attempts = 0;
      while (!ctrl.signal.aborted && !viewRef.current.ended) {
        try {
          const from = viewRef.current.nextIndex;
          const res = await fetch(
            `/api/copilot/stream?handle=${encodeURIComponent(h)}&from=${from}`,
            { cache: 'no-store', signal: ctrl.signal }
          );
          if (!res.ok || !res.body) throw new Error(String(res.status));
          attempts = 0;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const { lines, rest } = splitNdjson(buffer);
            buffer = rest;
            apply(lines);
          }
          apply(splitNdjson(`${buffer}\n`).lines);
          if (viewRef.current.transport === 'ended') return;
        } catch {
          if (ctrl.signal.aborted) return;
          attempts += 1;
          if (attempts > 5) {
            setFailed('stream');
            return;
          }
        }
        await new Promise((r) => setTimeout(r, Math.min(500 * attempts, 3000)));
        viewRef.current = { ...viewRef.current, transport: 'open' };
      }
    },
    [apply]
  );

  const send = useCallback(
    async (text: string) => {
      const message = text.trim();
      if (!message || sending) return;
      setSending(true);
      setFailed(null);
      try {
        const res = await fetch('/api/copilot/message', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message, handle }),
        });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { handle: string };
        setDraft('');
        if (body.handle !== handle || !streamRef.current) {
          streamRef.current?.abort();
          const ctrl = new AbortController();
          streamRef.current = ctrl;
          setHandle(body.handle);
          void follow(body.handle, ctrl);
        }
      } catch {
        setFailed('send');
      } finally {
        setSending(false);
      }
    },
    [follow, handle, sending]
  );

  const reset = () => {
    streamRef.current?.abort();
    streamRef.current = null;
    viewRef.current = emptyCopilotView();
    setView(viewRef.current);
    setHandle(null);
    setFailed(null);
    setDraft('');
  };

  if (configured === null)
    return (
      <p className="text-muted-foreground text-sm" aria-busy="true">
        <Loader2 className="size-4 animate-spin" aria-hidden />
      </p>
    );
  if (!configured)
    return (
      <EmptyState
        icon={Sparkles}
        title={t('notSetUpTitle')}
        hint={t('notSetUpHint')}
      />
    );

  const liveText = Object.values(view.live).join('');
  const busy = sending || view.working;
  const empty = view.messages.length === 0 && !liveText && !busy;

  return (
    <div className="flex min-h-[60vh] min-w-0 flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="max-w-2xl space-y-1">
          <p className="text-sm font-medium">{t('colleague')}</p>
          <p className="text-muted-foreground text-sm">{t('intro')}</p>
        </div>
        {handle && (
          <Button variant="outline" size="sm" onClick={reset}>
            <RotateCcw className="size-4" aria-hidden />
            {t('newConversation')}
          </Button>
        )}
      </div>

      <div
        className="bg-card flex-1 space-y-3 overflow-y-auto rounded-xl border p-4"
        aria-live="polite"
      >
        {empty ? (
          <div className="space-y-3">
            <p className="text-muted-foreground text-sm">{t('startHint')}</p>
            <div className="flex flex-wrap gap-2">
              {STARTERS.map((k) => (
                <Button
                  key={k}
                  variant="outline"
                  size="sm"
                  className="h-auto py-1.5 text-start whitespace-normal"
                  onClick={() => void send(t(`starters.${k}`))}
                >
                  {t(`starters.${k}`)}
                </Button>
              ))}
            </div>
          </div>
        ) : (
          view.messages.map((m) => (
            <div
              key={m.id}
              className={cn(
                'max-w-[85%] rounded-xl px-3 py-2 text-sm whitespace-pre-wrap',
                m.role === 'user'
                  ? 'bg-primary text-primary-foreground ms-auto'
                  : m.narration
                    ? 'text-muted-foreground px-0 py-0 text-xs'
                    : 'bg-card-2'
              )}
            >
              {m.text}
            </div>
          ))
        )}
        {liveText && (
          <div className="bg-card-2 max-w-[85%] rounded-xl px-3 py-2 text-sm whitespace-pre-wrap">
            {liveText}
          </div>
        )}
        {busy && (
          <p className="text-muted-foreground flex items-center gap-2 text-xs">
            {view.activity ? (
              <>
                <Wrench className="size-3.5" aria-hidden />
                {t('lookingUp', { tool: toolName(view.activity) })}
              </>
            ) : (
              <>
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
                {t('thinking')}
              </>
            )}
          </p>
        )}
        {(view.error || failed) && (
          <p className="text-destructive text-sm">
            {failed === 'send'
              ? t('sendFailed')
              : failed === 'stream'
                ? t('streamFailed')
                : t('turnFailed', { code: view.error ?? '' })}
          </p>
        )}
        {view.ended && (
          <p className="text-muted-foreground text-xs">{t('ended')}</p>
        )}
        <div ref={endRef} />
      </div>

      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(draft);
        }}
      >
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(draft);
            }
          }}
          maxLength={COPILOT_MESSAGE_MAX}
          rows={2}
          placeholder={t('placeholder')}
          aria-label={t('placeholder')}
          disabled={view.ended}
          className="min-h-0 flex-1 resize-none"
        />
        <Button
          type="submit"
          size="icon"
          disabled={!draft.trim() || busy || view.ended}
          aria-label={t('send')}
        >
          {sending ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : (
            <Send className="size-4 rtl:rotate-180" aria-hidden />
          )}
        </Button>
      </form>
      <p className="text-muted-foreground text-xs">{t('footnote')}</p>
    </div>
  );
}
