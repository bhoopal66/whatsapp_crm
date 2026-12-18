'use client';

/**
 * The morning brief on My worklist (453): the person's own brief of the
 * day, read under RLS (each person reads only theirs). Urgent first, then
 * High, then Regular, with today's meetings and reminders on top.
 *
 * "Go through one by one" shows one item at a time and asks what to do
 * with it: draft a reply (the inbox's own /api/ai/draft, which never
 * sends: the draft opens in the chat's reply box for the person to edit
 * and send), open the chat, mark it done, or leave it for later. Each
 * answer is kept with morning_brief_item_set, so the walk resumes where
 * it stopped. "Make my brief now" builds it for a person who has none.
 *
 * Only where the workspace's brief is on (GET /api/morning-brief): with it
 * off, or that answer missing, the panel shows nothing at all.
 */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ArrowRight,
  CalendarClock,
  Check,
  Clock,
  ExternalLink,
  MessageSquareText,
  PenLine,
  RefreshCw,
  Sparkles,
  Sunrise,
} from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/hooks/use-auth';
import {
  briefEnabled,
  buildOutcome,
  clampIndex,
  loadedBrief,
  localDateTimeValue,
  moveTimeOk,
  type BriefLoadState,
} from '@/lib/morning-brief/panel';
import {
  reasonParts,
  canDraftItem,
  draftsOnOpen,
  firstOpenIndex,
  moveDefault,
  nextOpenIndex,
  taskIdOf,
} from '@/lib/morning-brief/reasons';
import {
  countByPriority,
  type BriefItem,
  type BriefItemState,
  type BriefPriority,
  type MorningBriefRow,
} from '@/lib/morning-brief/types';
import { putComposerPrefill, sessionStore } from '@/lib/pbx/timeline';
import { createClient } from '@/lib/supabase/client';
import { cn } from '@/lib/utils';
import { chatHref } from '@/lib/inbox/note-link';

const PRIORITY_STYLE: Record<BriefPriority, string> = {
  urgent: 'bg-destructive-soft text-destructive',
  high: 'bg-warning-soft text-foreground',
  regular: 'bg-card-2 text-muted-foreground',
};

/** The chat, opened at the note when it is an unanswered mention. */
function itemHref(item: BriefItem): string {
  return chatHref(
    item.conversationId as string,
    item.kind === 'chat' && item.reasons.includes('mention_unanswered')
      ? item.mentionNoteId
      : null
  );
}

function atNote(item: BriefItem): boolean {
  return (
    item.kind === 'chat' &&
    item.reasons.includes('mention_unanswered') &&
    !!item.mentionNoteId
  );
}

async function readLatest(): Promise<MorningBriefRow | null | 'failed'> {
  const { data, error } = await createClient()
    .from('morning_briefs')
    .select('id, local_date, built_at, items, today, ai_used, item_states')
    .order('local_date', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) return 'failed';
  return (data as MorningBriefRow | null) ?? null;
}

/** Whether the active workspace's brief is on; a failed answer is "off". */
async function readEnabled(): Promise<boolean> {
  try {
    const res = await fetch('/api/morning-brief', { cache: 'no-store' });
    return briefEnabled(res.status, await res.json().catch(() => null));
  } catch {
    return false;
  }
}

/** What the panel holds, for the workspace it was read for. */
interface Loaded {
  account: string;
  enabled: boolean;
  row: MorningBriefRow | null;
  state: BriefLoadState;
}

export function MorningBriefPanel() {
  const t = useTranslations('MorningBrief');
  const format = useFormatter();
  const router = useRouter();
  const { accountId } = useAuth();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [building, setBuilding] = useState(false);
  const [walk, setWalk] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // A brief read for another workspace is never shown here.
  const current = loaded && loaded.account === accountId ? loaded : null;
  const row = current?.row ?? null;

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    void Promise.all([readEnabled(), readLatest()]).then(([enabled, next]) => {
      if (!live) return;
      setWalk(null);
      setNow(Date.now());
      setLoaded({ account: accountId, enabled, ...loadedBrief(next) });
    });
    return () => {
      live = false;
    };
  }, [accountId]);

  const build = async () => {
    const account = accountId;
    const update = (patch: Partial<Loaded>) =>
      setLoaded((l) => (l && l.account === account ? { ...l, ...patch } : l));
    setBuilding(true);
    try {
      const res = await fetch('/api/morning-brief', { method: 'POST' });
      const outcome = buildOutcome(res.status);
      if (outcome === 'off') update({ enabled: false });
      else if (outcome === 'too_often') toast.error(t('buildTooOften'));
      else if (outcome === 'failed') toast.error(t('buildFailed'));
      else {
        const next = await readLatest();
        setNow(Date.now());
        update(loadedBrief(next));
      }
    } catch {
      toast.error(t('buildFailed'));
    } finally {
      setBuilding(false);
    }
  };

  const mark = useCallback(
    async (item: BriefItem, s: BriefItemState) => {
      if (!row) return;
      const { data, error } = await createClient().rpc(
        'morning_brief_item_set',
        {
          p_brief: row.id,
          p_item: item.id,
          p_state: s,
        }
      );
      if (error) {
        toast.error(t('markFailed'));
        return;
      }
      setLoaded((l) =>
        l?.row && l.row.id === row.id
          ? {
              ...l,
              row: {
                ...l.row,
                item_states: data as MorningBriefRow['item_states'],
              },
            }
          : l
      );
    },
    [row, t]
  );

  if (!current || !current.enabled || current.state === 'failed') return null;

  return (
    <section
      aria-labelledby="morning-brief-title"
      className="bg-card rounded-lg border"
      data-testid="morning-brief"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Sunrise className="text-primary size-5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <h2 id="morning-brief-title" className="text-base font-semibold">
              {t('title')}
            </h2>
            {row && (
              <p className="text-muted-foreground text-xs">
                {t('madeAt', {
                  date: format.dateTime(
                    new Date(`${row.local_date}T12:00:00Z`),
                    {
                      weekday: 'long',
                      day: 'numeric',
                      month: 'long',
                      timeZone: 'UTC',
                    }
                  ),
                  time: format.dateTime(new Date(row.built_at), {
                    hour: '2-digit',
                    minute: '2-digit',
                  }),
                })}
                {!row.ai_used && row.items.length > 0 && ` · ${t('noAi')}`}
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {row && <PriorityChips items={row.items} />}
          <Button
            variant="outline"
            size="sm"
            onClick={build}
            disabled={building}
          >
            <RefreshCw
              className={cn('size-3.5', building && 'animate-spin')}
              aria-hidden
            />
            {row ? t('refresh') : t('makeNow')}
          </Button>
        </div>
      </div>

      {!row ? (
        <p className="text-muted-foreground px-4 py-4 text-sm">{t('none')}</p>
      ) : (
        <div className="flex flex-col gap-4 p-4">
          {row.today.length > 0 && (
            <div className="bg-info-soft flex flex-wrap items-center gap-2 rounded-md px-3 py-2">
              <span className="text-primary me-1 text-xs font-semibold tracking-wide uppercase">
                {t('today')}
              </span>
              {row.today.map((e) => (
                <span
                  key={`${e.id}:${e.start}`}
                  className="bg-card inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs"
                >
                  {e.kind === 'task' ? (
                    <Clock className="size-3" aria-hidden />
                  ) : (
                    <CalendarClock className="size-3" aria-hidden />
                  )}
                  <span className="font-medium">
                    {e.allDay
                      ? t('allDay')
                      : format.dateTime(new Date(e.start), {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                  </span>
                  {e.kind === 'task'
                    ? t('reminder', { title: e.title })
                    : e.title}
                </span>
              ))}
            </div>
          )}

          {row.items.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('empty')}</p>
          ) : walk !== null ? (
            <WalkThrough
              row={row}
              index={walk}
              now={now}
              onIndex={setWalk}
              onClose={() => setWalk(null)}
              onMark={mark}
              onOpenWithDraft={(item, text) => {
                if (!item.conversationId) return;
                putComposerPrefill(sessionStore(), item.conversationId, text);
                void mark(item, 'drafted');
                router.push(chatHref(item.conversationId));
              }}
            />
          ) : (
            <>
              <div>
                <Button size="sm" onClick={() => setWalk(firstOpenIndex(row))}>
                  <Sparkles className="size-3.5" aria-hidden />
                  {t('walk')}
                </Button>
              </div>
              <BriefList row={row} now={now} onOpen={(i) => setWalk(i)} />
            </>
          )}
        </div>
      )}
    </section>
  );
}

function PriorityChips({ items }: { items: readonly BriefItem[] }) {
  const t = useTranslations('MorningBrief');
  const n = countByPriority(items);
  return (
    <>
      {(['urgent', 'high', 'regular'] as const).map((p) => (
        <span
          key={p}
          className={cn(
            'rounded-full px-2.5 py-1 text-xs font-semibold',
            PRIORITY_STYLE[p]
          )}
        >
          {t(`count.${p}`, { count: n[p] })}
        </span>
      ))}
    </>
  );
}

function useReasonLine() {
  const t = useTranslations('MorningBrief');
  return (item: BriefItem, now: number) =>
    reasonParts(item, now)
      .map((p) => t(p.key, p.values))
      .join(' · ');
}

function itemTitle(
  item: BriefItem,
  t: (key: 'reminderItem' | 'customer') => string
): string {
  if (item.kind === 'task') return t('reminderItem');
  return item.name ?? t('customer');
}

function BriefList({
  row,
  now,
  onOpen,
}: {
  row: MorningBriefRow;
  now: number;
  onOpen: (index: number) => void;
}) {
  const t = useTranslations('MorningBrief');
  const reason = useReasonLine();
  return (
    <div className="flex flex-col gap-3">
      {(['urgent', 'high', 'regular'] as const).map((p) => {
        const list = row.items
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => item.priority === p);
        if (list.length === 0) return null;
        return (
          <div key={p} className="flex flex-col gap-1.5">
            <h3
              className={cn(
                'text-xs font-semibold tracking-wide uppercase',
                p === 'urgent' ? 'text-destructive' : 'text-muted-foreground'
              )}
            >
              {t(`section.${p}`)}
            </h3>
            <ul className="divide-y rounded-md border">
              {list.map(({ item, index }) => {
                const s = row.item_states[item.id]?.state;
                return (
                  <li
                    key={item.id}
                    className="flex items-start gap-3 px-3 py-2"
                  >
                    <span className="text-muted-foreground w-5 shrink-0 pt-0.5 text-xs font-semibold">
                      {index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpen(index)}
                      className={cn(
                        'flex min-w-0 flex-1 flex-col gap-0.5 text-start',
                        (s === 'done' || s === 'later') && 'opacity-60'
                      )}
                    >
                      <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        {itemTitle(item, t)}
                        {item.kind === 'chat' && item.tag && (
                          <Badge variant="outline">{item.tag}</Badge>
                        )}
                        {s && (
                          <Badge variant="secondary">{t(`state.${s}`)}</Badge>
                        )}
                      </span>
                      <span className="text-muted-foreground text-xs">
                        {reason(item, now)}
                      </span>
                      {item.summary && (
                        <span className="text-sm">{item.summary}</span>
                      )}
                      {item.next && (
                        <span className="text-primary text-sm font-medium">
                          {t('next', { step: item.next })}
                        </span>
                      )}
                    </button>
                    {item.conversationId && (
                      <Link
                        href={itemHref(item)}
                        className={buttonVariants({
                          variant: 'ghost',
                          size: 'sm',
                        })}
                      >
                        {atNote(item) ? t('openNote') : t('openChat')}
                      </Link>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

function WalkThrough({
  row,
  index,
  now,
  onIndex,
  onClose,
  onMark,
  onOpenWithDraft,
}: {
  row: MorningBriefRow;
  index: number;
  now: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onMark: (item: BriefItem, s: BriefItemState) => Promise<void>;
  onOpenWithDraft: (item: BriefItem, text: string) => void;
}) {
  const t = useTranslations('MorningBrief');
  const reason = useReasonLine();
  const router = useRouter();
  // A refresh mid-walk can shorten the list under the walk.
  const at = clampIndex(index, row.items.length);
  const item = row.items[at];
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [taskBusy, setTaskBusy] = useState(false);
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const [moveMin, setMoveMin] = useState('');
  const allHandled = useMemo(() => nextOpenIndex(row, -1) === -1, [row]);
  const text = draft?.id === item.id ? draft.text : null;

  const answer = async (s: 'done' | 'later') => {
    await onMark(item, s);
    setDraft(null);
    // The row in hand does not have this answer yet: skip this item too.
    const pending = {
      ...row,
      item_states: { ...row.item_states, [item.id]: { state: s, at: '' } },
    };
    const next = nextOpenIndex(pending, at);
    if (next === -1) onClose();
    else onIndex(next);
  };

  const itemId = item.id;
  const chatId = item.conversationId;
  const followUp = item.kind === 'chat' && item.reasons.includes('quiet');
  // Never a personal chat, by hand or by itself (canDraftItem).
  const canDraft = canDraftItem(item);
  const makeDraft = useCallback(async () => {
    if (!chatId || !canDraft) return;
    setDrafting(true);
    try {
      const res = await fetch('/api/ai/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: chatId,
          ...(followUp ? { follow_up: true } : {}),
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        draft?: string;
        code?: string;
      } | null;
      if (!res.ok || !body?.draft) {
        toast.error(
          body?.code === 'ai_not_configured' ? t('draftNoAi') : t('draftFailed')
        );
        return;
      }
      setDraft({ id: itemId, text: body.draft });
    } catch {
      toast.error(t('draftFailed'));
    } finally {
      setDrafting(false);
    }
  }, [chatId, canDraft, itemId, followUp, t]);

  // A customer waiting or unread: the draft is ready when the item shows
  // (once per item; a failure leaves the Draft button).
  const [tried, setTried] = useState<string | null>(null);
  const autoDraft = draftsOnOpen(item) && tried !== item.id && text === null;
  useEffect(() => {
    if (!autoDraft || drafting) return;
    setTried(itemId);
    void makeDraft();
  }, [autoDraft, drafting, itemId, makeDraft]);
  const taskId = item.kind === 'task' ? taskIdOf(item.id) : null;

  // An overdue reminder: done, moved or opened from here (bhoopal,
  // 2026-12-18). The tasks API decides who may change it.
  const patchTask = async (body: Record<string, string>): Promise<boolean> => {
    if (!taskId) return false;
    setTaskBusy(true);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) toast.error(t('taskFailed'));
      return res.ok;
    } catch {
      toast.error(t('taskFailed'));
      return false;
    } finally {
      setTaskBusy(false);
    }
  };
  const taskDone = async () => {
    if (await patchTask({ status: 'done' })) await answer('done');
  };
  const taskMove = async () => {
    if (!moveTo) return;
    if (!moveTimeOk(moveTo, new Date())) {
      toast.error(t('taskMovePast'));
      return;
    }
    if (await patchTask({ dueAt: new Date(moveTo).toISOString() })) {
      setMoveTo(null);
      toast.success(t('taskMoved'));
      await answer('later');
    }
  };
  const s = row.item_states[item.id]?.state;

  return (
    <div
      className="flex flex-col gap-3 rounded-md border p-4"
      aria-live="polite"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground text-xs">
          {t('walkProgress', { n: at + 1, total: row.items.length })}
          {allHandled && ` · ${t('walkAllDone')}`}
        </p>
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t('walkClose')}
        </Button>
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              'rounded-full px-2 py-0.5 text-xs font-semibold',
              PRIORITY_STYLE[item.priority]
            )}
          >
            {t(`section.${item.priority}`)}
          </span>
          <span className="text-base font-semibold">{itemTitle(item, t)}</span>
          {s && <Badge variant="secondary">{t(`state.${s}`)}</Badge>}
        </div>
        <p className="text-muted-foreground text-sm">{reason(item, now)}</p>
        {item.kind === 'task' && <p className="text-sm">{item.title}</p>}
        {item.summary && <p className="text-sm">{item.summary}</p>}
        {item.next && (
          <p className="text-primary text-sm font-medium">
            {t('next', { step: item.next })}
          </p>
        )}
        {item.kind === 'chat' && item.optedOut && (
          <p className="text-warning text-xs">{t('optedOut')}</p>
        )}
      </div>

      <p className="text-sm font-medium">{t('walkAsk')}</p>
      {text !== null ? (
        <div className="flex flex-col gap-2">
          <Textarea
            value={text}
            onChange={(e) => setDraft({ id: item.id, text: e.target.value })}
            rows={4}
            aria-label={t('draftLabel')}
          />
          <p className="text-muted-foreground text-xs">{t('draftHelp')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => onOpenWithDraft(item, text)}
              disabled={!text.trim()}
            >
              <MessageSquareText className="size-3.5" aria-hidden />
              {t('draftUse')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={makeDraft}
              disabled={drafting}
            >
              <RefreshCw
                className={cn('size-3.5', drafting && 'animate-spin')}
                aria-hidden
              />
              {t('draftAgain')}
            </Button>
          </div>
        </div>
      ) : taskId ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => void taskDone()}
              disabled={taskBusy}
            >
              <Check className="size-3.5" aria-hidden />
              {t('taskDone')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={taskBusy}
              onClick={() => {
                const d = new Date();
                setMoveMin(localDateTimeValue(d));
                setMoveTo(moveTo === null ? moveDefault(d) : null);
              }}
            >
              <CalendarClock className="size-3.5" aria-hidden />
              {t('taskMove')}
            </Button>
            {(item.contactId || item.conversationId) && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  void onMark(item, 'opened');
                  router.push(
                    item.contactId
                      ? `/contacts/${encodeURIComponent(item.contactId)}`
                      : chatHref(item.conversationId as string)
                  );
                }}
              >
                <ExternalLink className="size-3.5" aria-hidden />
                {t('taskOpen')}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void answer('later')}
            >
              <Clock className="size-3.5" aria-hidden />
              {t('later')}
            </Button>
          </div>
          {moveTo !== null && (
            <div className="flex flex-wrap items-end gap-2">
              <Input
                type="datetime-local"
                min={moveMin}
                value={moveTo}
                onChange={(e) => setMoveTo(e.target.value)}
                aria-label={t('taskMoveTo')}
                className="w-56"
              />
              <Button
                size="sm"
                onClick={() => void taskMove()}
                disabled={taskBusy || !moveTo}
              >
                {t('taskMoveSave')}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {canDraft && (
            <Button size="sm" onClick={makeDraft} disabled={drafting}>
              <PenLine className="size-3.5" aria-hidden />
              {drafting ? t('drafting') : t('draft')}
            </Button>
          )}
          {item.conversationId && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void onMark(item, 'opened');
                router.push(itemHref(item));
              }}
            >
              {atNote(item) ? t('openNote') : t('openChat')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void answer('done')}
          >
            <Check className="size-3.5" aria-hidden />
            {t('done')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void answer('later')}
          >
            <Clock className="size-3.5" aria-hidden />
            {t('later')}
          </Button>
        </div>
      )}

      <div className="flex justify-between border-t pt-3">
        <Button
          variant="ghost"
          size="sm"
          disabled={at === 0}
          onClick={() => {
            setDraft(null);
            onIndex(at - 1);
          }}
        >
          <ArrowLeft className="size-3.5 rtl:rotate-180" aria-hidden />
          {t('previous')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={at >= row.items.length - 1}
          onClick={() => {
            setDraft(null);
            onIndex(at + 1);
          }}
        >
          {t('skip')}
          <ArrowRight className="size-3.5 rtl:rotate-180" aria-hidden />
        </Button>
      </div>
    </div>
  );
}
