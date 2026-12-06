'use client';

// The imported WhatsApp history of one customer (migration 400), newest
// page first, "Load older" via the route's nextBefore, with search. The
// customer's messages sit on the start side, ours on the end side. Media
// is fetched only when asked for, as a 5-minute signed URL that the
// storage policy grants only to people who can see the message row.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { FileText, ImageOff, Loader2, Search } from 'lucide-react';

import { FailedLine } from '@/components/contacts/customer/failed-line';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { createClient } from '@/lib/supabase/client';
import { cn } from '@/lib/utils';
import {
  formatBytes,
  mediaPresentation,
  mediaUrlOptions,
  messageKind,
  messagesUrl,
  reactionList,
} from '@/lib/wa-history/ui';

export interface MessageRow {
  id: string;
  wa_key_id: string;
  from_me: boolean;
  sent_at: string;
  sender: string | null;
  kind: string;
  body: string | null;
  caption: string | null;
  media_path: string | null;
  media_mime: string | null;
  media_size: number | null;
  media_name: string | null;
  media_missing: boolean;
  reply_to_key_id: string | null;
  quoted_text: string | null;
  reactions: unknown;
}

const PAGE = 50;

export function HistoryViewer({
  contactId,
  onClose,
}: {
  contactId: string;
  onClose: () => void;
}) {
  const t = useTranslations('WaHistory.viewer');
  const [draft, setDraft] = useState('');
  const [q, setQ] = useState('');
  // Newest first, as the route answers; shown oldest at the top.
  const [rows, setRows] = useState<MessageRow[] | null>(null);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reload, setReload] = useState(0);

  const load = useCallback(
    async (before: string | null) => {
      const r = await fetch(
        messagesUrl(contactId, { before, q, limit: PAGE }),
        { cache: 'no-store' }
      );
      const j = r.ok
        ? ((await r.json().catch(() => null)) as {
            messages?: MessageRow[];
            nextBefore?: string | null;
          } | null)
        : null;
      if (!j || !Array.isArray(j.messages)) throw new Error('load');
      return { messages: j.messages, nextBefore: j.nextBefore ?? null };
    },
    [contactId, q]
  );

  useEffect(() => {
    let live = true;
    setRows(null);
    setFailed(false);
    load(null)
      .then((p) => {
        if (!live) return;
        setRows(p.messages);
        setNextBefore(p.nextBefore);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [load, reload]);

  const older = async () => {
    if (!nextBefore || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const p = await load(nextBefore);
      setRows((r) => [...(r ?? []), ...p.messages]);
      setNextBefore(p.nextBefore);
    } catch {
      setFailed(true);
    } finally {
      setLoadingOlder(false);
    }
  };

  const shown = useMemo(() => (rows ? [...rows].reverse() : []), [rows]);

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex h-[min(80dvh,48rem)] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
        </DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setQ(draft.trim());
          }}
        >
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t('search')}
            aria-label={t('search')}
          />
          <Button type="submit" variant="outline" size="sm">
            <Search className="size-3.5" aria-hidden />
            {t('searchAction')}
          </Button>
        </form>
        <div className="bg-card-2 min-h-0 flex-1 space-y-2 overflow-y-auto rounded-md p-3">
          {failed ? (
            <FailedLine onRetry={() => setReload((n) => n + 1)} />
          ) : rows === null ? (
            <div className="bg-muted h-24 animate-pulse rounded" aria-hidden />
          ) : rows.length === 0 ? (
            <p className="text-muted-foreground p-4 text-center text-sm">
              {q ? t('noMatches') : t('empty')}
            </p>
          ) : (
            <>
              {nextBefore && (
                <div className="flex justify-center">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={loadingOlder}
                    onClick={() => void older()}
                  >
                    {loadingOlder && (
                      <Loader2 className="size-3.5 animate-spin" aria-hidden />
                    )}
                    {t('loadOlder')}
                  </Button>
                </div>
              )}
              <ul className="space-y-2">
                {shown.map((m) => (
                  <MessageBubble key={m.id} m={m} />
                ))}
              </ul>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function MessageBubble({ m }: { m: MessageRow }) {
  const t = useTranslations('WaHistory.viewer');
  const locale = useLocale();
  const kind = messageKind(m.kind);
  const reactions = reactionList(m.reactions);
  const at = new Date(m.sent_at);
  const time = Number.isNaN(at.getTime())
    ? ''
    : at.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const text = m.body ?? '';
  return (
    <li className={cn('flex', m.from_me ? 'justify-end' : 'justify-start')}>
      <div
        className={cn(
          'max-w-[85%] space-y-1 rounded-lg border px-3 py-2 text-sm',
          m.from_me
            ? 'bg-primary/10 border-primary/20 rounded-ee-sm'
            : 'bg-card border-border rounded-es-sm'
        )}
      >
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
          <span className="font-medium">
            {m.from_me ? t('us') : (m.sender ?? t('customer'))}
          </span>
          {kind !== 'text' && (
            <span className="bg-muted rounded px-1.5 py-0.5">
              {t(`kinds.${kind}`)}
            </span>
          )}
        </div>
        {m.quoted_text && (
          <blockquote className="border-border text-muted-foreground border-s-2 ps-2 text-xs whitespace-pre-wrap">
            {m.quoted_text}
          </blockquote>
        )}
        {m.media_missing ? (
          <p className="text-muted-foreground flex items-center gap-1 text-xs">
            <ImageOff className="size-3.5" aria-hidden />
            {t('mediaMissing')}
          </p>
        ) : (
          m.media_path && <MessageMedia m={m} />
        )}
        {text && (
          <p
            className={cn(
              'break-words whitespace-pre-wrap',
              kind === 'deleted' || kind === 'system'
                ? 'text-muted-foreground italic'
                : ''
            )}
          >
            {text}
          </p>
        )}
        {m.caption && (
          <p className="break-words whitespace-pre-wrap">{m.caption}</p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-1">
          {reactions.map(([emoji, n]) => (
            <span
              key={emoji}
              className="bg-muted rounded-full px-1.5 text-xs"
              aria-label={t('reaction', { emoji, count: n })}
            >
              {emoji}
              {n > 1 ? ` ${n}` : ''}
            </span>
          ))}
          <time
            dateTime={m.sent_at}
            className="text-muted-foreground text-[11px]"
          >
            {time}
          </time>
        </div>
      </div>
    </li>
  );
}

function MessageMedia({ m }: { m: MessageRow }) {
  const t = useTranslations('WaHistory.viewer');
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const how = mediaPresentation(m.kind, m.media_mime);

  const fetchUrl = async () => {
    if (!m.media_path) return;
    setState('loading');
    // A file (SVG included: it can carry script) is signed as a download
    // so the storage origin serves it as an attachment, never rendered.
    const { data, error } = await createClient()
      .storage.from('wa-history-media')
      .createSignedUrl(m.media_path, 300, mediaUrlOptions(how, m.media_name));
    if (error || !data?.signedUrl) return setState('failed');
    setUrl(data.signedUrl);
    setState('idle');
  };

  if (!url) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Button
          size="xs"
          variant="outline"
          disabled={state === 'loading'}
          onClick={() => void fetchUrl()}
        >
          {state === 'loading' && (
            <Loader2 className="size-3 animate-spin" aria-hidden />
          )}
          {t('showMedia')}
        </Button>
        <span className="text-muted-foreground">
          {[m.media_name, m.media_size ? formatBytes(m.media_size) : null]
            .filter(Boolean)
            .join(' · ')}
        </span>
        {state === 'failed' && (
          <span className="text-destructive">{t('mediaFailed')}</span>
        )}
      </div>
    );
  }
  switch (how) {
    case 'image':
      return (
        // eslint-disable-next-line @next/next/no-img-element -- a short-lived signed URL, not an optimisable asset
        <img
          src={url}
          alt={m.media_name ?? t('kinds.image')}
          className="max-h-72 rounded-md"
        />
      );
    case 'video':
      return <video src={url} controls className="max-h-72 rounded-md" />;
    case 'audio':
      return <audio src={url} controls className="w-full" />;
    case 'file':
      return (
        <a
          href={url}
          download={m.media_name || true}
          rel="noopener noreferrer"
          className="text-primary flex items-center gap-1 text-xs underline"
        >
          <FileText className="size-3.5" aria-hidden />
          {m.media_name ?? t('kinds.document')}
        </a>
      );
    default: {
      const never: never = how;
      return never;
    }
  }
}
