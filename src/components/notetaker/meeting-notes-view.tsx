'use client';

/**
 * Meeting notes (migration 359): paste a Google Meet link and the
 * workspace's note taker (its own Vexa server) joins the call; when the
 * meeting ends the CRM writes the notes: a summary, key points,
 * decisions and action items, with the transcript under them.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { notesFromJson } from '@/lib/notetaker/notes-format';
import type { SessionRow } from '@/lib/notetaker/sessions';
import { isLive } from '@/lib/notetaker/status';
import { clock } from '@/lib/notetaker/transcript';
import {
  durationMinutes,
  linkedSession,
  needsPolling,
  sessionName,
  statusTone,
  type ListedSession,
} from '@/lib/notetaker/ui';
import { cn } from '@/lib/utils';

const POLL_MS = 20_000;

const TONE: Record<ReturnType<typeof statusTone>, string> = {
  live: 'bg-success-soft text-success',
  done: 'bg-card-2 text-foreground',
  failed: 'bg-destructive-soft text-destructive',
  waiting: 'bg-warning-soft text-warning',
};

export function MeetingNotesView() {
  const t = useTranslations('Notetaker');
  const locale = useLocale();
  const id = useId();
  const [sessions, setSessions] = useState<ListedSession[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [link, setLink] = useState('');
  const [title, setTitle] = useState('');
  const [sending, setSending] = useState(false);
  const [notSetUp, setNotSetUp] = useState(false);
  // A link naming a session opens it once, on the first list that has it.
  const linkOpened = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/notetaker/sessions', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { sessions: ListedSession[] };
      setSessions(body.sessions);
      setLoadFailed(false);
      if (!linkOpened.current) {
        linkOpened.current = true;
        const linked = linkedSession(window.location.search, body.sessions);
        if (linked) setOpenId(linked);
      }
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const polling = sessions ? needsPolling(sessions) : false;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [polling, load]);

  const send = async () => {
    if (!link.trim() || sending) return;
    setSending(true);
    try {
      const res = await fetch('/api/notetaker/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meetingLink: link, title: title || undefined }),
      });
      const body = (await res.json().catch(() => null)) as {
        session?: ListedSession;
        error?: string;
        code?: string;
      } | null;
      if (!res.ok || !body?.session) {
        if (body?.code === 'not_set_up') setNotSetUp(true);
        toast.error(
          body?.code === 'already_taken'
            ? t('alreadyTaken')
            : (body?.error ?? t('sendFailed'))
        );
        return;
      }
      setLink('');
      setTitle('');
      setNotSetUp(false);
      toast.success(t('sent'));
      setSessions((prev) => [body.session!, ...(prev ?? [])]);
      setOpenId(body.session.id);
    } catch {
      toast.error(t('sendFailed'));
    } finally {
      setSending(false);
    }
  };

  const dateFmt = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    [locale]
  );

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 p-4 sm:p-6">
      <div>
        <h1 className="text-foreground text-xl font-semibold tracking-tight">
          {t('title')}
        </h1>
        <p className="text-muted-foreground text-sm">{t('subtitle')}</p>
      </div>

      <Card>
        <CardContent className="space-y-3 text-sm">
          <div className="grid gap-3 sm:grid-cols-[2fr_1fr_auto] sm:items-end">
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-link`}>{t('linkLabel')}</Label>
              <Input
                id={`${id}-link`}
                value={link}
                onChange={(e) => setLink(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void send();
                }}
                placeholder="https://meet.google.com/abc-defg-hij"
                dir="ltr"
                inputMode="url"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-title`}>{t('titleLabel')}</Label>
              <Input
                id={`${id}-title`}
                value={title}
                maxLength={200}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('titlePlaceholder')}
              />
            </div>
            <Button
              onClick={() => void send()}
              disabled={sending || !link.trim()}
            >
              {sending ? t('sending') : t('send')}
            </Button>
          </div>
          <p className="text-muted-foreground text-xs">{t('admitHint')}</p>
          {notSetUp && (
            <p className="bg-warning-soft text-warning rounded-md px-3 py-2 text-xs">
              {t('notSetUp')}
            </p>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div className="space-y-2">
          {loadFailed && (
            <Card>
              <CardContent className="flex items-center gap-3 text-sm">
                {t('loadFailed')}
                <Button variant="outline" size="sm" onClick={() => void load()}>
                  {t('retry')}
                </Button>
              </CardContent>
            </Card>
          )}
          {!sessions && !loadFailed && (
            <p className="text-muted-foreground text-sm">{t('loading')}</p>
          )}
          {sessions && sessions.length === 0 && (
            <p className="text-muted-foreground text-sm">{t('empty')}</p>
          )}
          {sessions?.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setOpenId(s.id)}
              className={cn(
                'bg-card hover:bg-card-2 w-full rounded-lg border p-3 text-start transition-colors',
                openId === s.id ? 'border-primary' : 'border-border'
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-foreground truncate font-medium">
                  {sessionName(s)}
                </span>
                <span
                  className={cn(
                    'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
                    TONE[statusTone(s.status)]
                  )}
                >
                  {t(`status.${s.status}`)}
                </span>
              </div>
              <div className="text-muted-foreground mt-1 flex flex-wrap gap-x-3 text-xs">
                <span>{dateFmt.format(new Date(s.created_at))}</span>
                {s.notes_status !== 'none' && (
                  <span>{t(`notesStatus.${s.notes_status}`)}</span>
                )}
              </div>
            </button>
          ))}
        </div>

        <div>
          {openId ? (
            <SessionDetail
              key={openId}
              id={openId}
              onChanged={() => void load()}
              dateFmt={dateFmt}
            />
          ) : (
            <p className="text-muted-foreground text-sm">{t('pickOne')}</p>
          )}
        </div>
      </div>
    </div>
  );
}

function SessionDetail({
  id,
  onChanged,
  dateFmt,
}: {
  id: string;
  onChanged: () => void;
  dateFmt: Intl.DateTimeFormat;
}) {
  const t = useTranslations('Notetaker');
  const [row, setRow] = useState<SessionRow | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<'stop' | 'refresh' | null>(null);
  const [showTranscript, setShowTranscript] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/notetaker/sessions/${encodeURIComponent(id)}`,
        {
          cache: 'no-store',
        }
      );
      if (!res.ok) throw new Error(String(res.status));
      setRow(((await res.json()) as { session: SessionRow }).session);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const changing = row
    ? isLive(row.status) || row.notes_status === 'pending'
    : false;
  useEffect(() => {
    if (!changing) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [changing, load]);

  const act = async (what: 'stop' | 'refresh') => {
    setBusy(what);
    try {
      const res = await fetch(
        `/api/notetaker/sessions/${encodeURIComponent(id)}/${encodeURIComponent(what)}`,
        {
          method: 'POST',
        }
      );
      const body = (await res.json().catch(() => null)) as {
        session?: SessionRow;
        error?: string;
      } | null;
      if (!res.ok || !body?.session) {
        toast.error(body?.error ?? t('actionFailed'));
        return;
      }
      setRow((prev) => ({ ...(prev ?? body.session!), ...body.session! }));
      onChanged();
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusy(null);
    }
  };

  if (failed)
    return (
      <Card>
        <CardContent className="flex items-center gap-3 text-sm">
          {t('loadFailed')}
          <Button variant="outline" size="sm" onClick={() => void load()}>
            {t('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  if (!row)
    return <p className="text-muted-foreground text-sm">{t('loading')}</p>;

  const notes = notesFromJson(row.notes);
  const minutes = durationMinutes(row.created_at, row.ended_at);
  const transcript = row.transcript ?? [];

  return (
    <Card>
      <CardContent className="space-y-5 text-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-foreground truncate text-base font-semibold">
              {sessionName(row)}
            </h2>
            <p className="text-muted-foreground text-xs">
              {dateFmt.format(new Date(row.created_at))}
              {minutes !== null && ` · ${t('minutes', { count: minutes })}`}
              {' · '}
              <a
                href={`https://meet.google.com/${row.native_meeting_id}`}
                target="_blank"
                rel="noreferrer"
                className="text-primary hover:underline"
                dir="ltr"
              >
                {row.native_meeting_id}
              </a>
            </p>
          </div>
          <div className="flex gap-2">
            {isLive(row.status) && (
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy}
                onClick={() => void act('stop')}
              >
                {busy === 'stop' ? t('stopping') : t('stop')}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={!!busy}
              onClick={() => void act('refresh')}
            >
              {busy === 'refresh'
                ? t('refreshing')
                : row.notes_status === 'failed'
                  ? t('writeAgain')
                  : t('refresh')}
            </Button>
          </div>
        </div>

        <p className="text-muted-foreground">
          {t(`statusLine.${row.status}`)}
          {row.status_detail && ` ${t('detail', { code: row.status_detail })}`}
        </p>

        {notes ? (
          <div className="space-y-4">
            {notes.summary && (
              <section>
                <h3 className="text-foreground mb-1 font-semibold">
                  {t('summary')}
                </h3>
                <p className="text-foreground whitespace-pre-wrap" dir="auto">
                  {notes.summary}
                </p>
              </section>
            )}
            <NotesList title={t('keyPoints')} items={notes.keyPoints} />
            <NotesList title={t('decisions')} items={notes.decisions} />
            {notes.actionItems.length > 0 && (
              <section>
                <h3 className="text-foreground mb-1 font-semibold">
                  {t('actionItems')}
                </h3>
                <ul className="space-y-1">
                  {notes.actionItems.map((a, i) => (
                    <li key={i} className="flex flex-wrap gap-x-2" dir="auto">
                      <span className="text-foreground">☐ {a.task}</span>
                      {a.owner && (
                        <span className="text-muted-foreground">
                          · {a.owner}
                        </span>
                      )}
                      {a.due && (
                        <span className="text-muted-foreground">· {a.due}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        ) : (
          row.notes_status !== 'none' && (
            <p
              className={cn(
                'rounded-md px-3 py-2 text-xs',
                row.notes_status === 'failed'
                  ? 'bg-destructive-soft text-destructive'
                  : 'bg-card-2 text-muted-foreground'
              )}
            >
              {t(`notesLine.${row.notes_status}`)}
              {row.notes_error && ` ${t('detail', { code: row.notes_error })}`}
            </p>
          )
        )}

        {transcript.length > 0 && (
          <section>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowTranscript((v) => !v)}
            >
              {showTranscript
                ? t('hideTranscript')
                : t('showTranscript', { count: transcript.length })}
            </Button>
            {showTranscript && (
              <ol className="border-border mt-2 max-h-96 space-y-1.5 overflow-y-auto rounded-md border p-3">
                {transcript.map((s, i) => (
                  <li key={i} className="text-foreground" dir="auto">
                    <span
                      className="text-muted-foreground me-2 text-xs tabular-nums"
                      dir="ltr"
                    >
                      {clock(s.start)}
                    </span>
                    {s.speaker && (
                      <span className="me-1 font-medium">{s.speaker}:</span>
                    )}
                    {s.text}
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
      </CardContent>
    </Card>
  );
}

function NotesList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h3 className="text-foreground mb-1 font-semibold">{title}</h3>
      <ul className="list-disc space-y-1 ps-5">
        {items.map((x, i) => (
          <li key={i} className="text-foreground" dir="auto">
            {x}
          </li>
        ))}
      </ul>
    </section>
  );
}
