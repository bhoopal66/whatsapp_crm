'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { BackLink } from '@/components/layout/back-link';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { Broadcast, BroadcastRecipient, RecipientStatus } from '@/types';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Loader2,
  Users,
  Send,
  CheckCheck,
  Eye,
  AlertCircle,
  MessageCircle,
  Filter,
  Download,
  ChevronDown,
  Trash2,
  PlayCircle,
  RotateCcw,
  CalendarClock,
  Workflow,
  UserCheck,
  ChevronLeft,
  ChevronRight,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { getBroadcastStatus, getRecipientStatus } from '@/lib/broadcast-status';
import { useTranslations } from 'next-intl';
import { ReplyClassesCard } from '@/components/broadcasts/reply-classes-card';
import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import { useFailureWords } from '@/hooks/use-failure-words';
import { RequestError } from '@/lib/http/failure';
import { replyAssigneeOptions } from '@/lib/broadcasts/reply-assignee';
import { buildCsv, CSV_TIME_ZONE, csvTime } from '@/lib/csv/build';
import {
  isUnconfirmedSend,
  RESENDABLE_FILTER,
} from '@/lib/broadcasts/unconfirmed-send';
import {
  REPLY_CLASS_LABEL_KEY,
  REPLY_CLASS_TONE,
  isReplyClass,
  matchesReplyClassFilter,
  type ReplyClassName,
} from '@/lib/broadcasts/reply-class-view';

/** Poll cadence while the campaign is sending. */
const POLL_INTERVAL_MS = 10_000;

interface StatCardProps {
  label: string;
  value: number;
  total: number;
  icon: React.ReactNode;
  color: string;
}

function StatCard({ label, value, total, icon, color }: StatCardProps) {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  return (
    <div className="border-border bg-card rounded-xl border p-4">
      <div className="flex items-center justify-between">
        <div
          className={`flex h-8 w-8 items-center justify-center rounded-lg ${color}`}
        >
          {icon}
        </div>
        <span className="text-muted-foreground text-xs">{pct}%</span>
      </div>
      <p className="text-foreground mt-3 text-2xl font-bold">
        {value.toLocaleString()}
      </p>
      <p className="text-muted-foreground text-xs">{label}</p>
    </div>
  );
}

interface FunnelStep {
  label: string;
  value: number;
  color: string;
}

/**
 * Pure-CSS funnel chart: decreasing-width rounded bars.
 * Width is relative to the largest step (typically Sent) so we
 * always render a full bar at the top and proportional tails.
 */
function FunnelChart({ steps }: { steps: FunnelStep[] }) {
  const t = useTranslations('Broadcasts.detail');
  const max = Math.max(...steps.map((s) => s.value), 1);
  return (
    <div className="border-border bg-card rounded-xl border p-4">
      <h2 className="text-foreground mb-4 text-sm font-medium">
        {t('funnel')}
      </h2>
      <div className="space-y-2">
        {steps.map((step) => {
          const pctOfMax = Math.max(5, Math.round((step.value / max) * 100));
          const pctOfSent =
            steps[0].value > 0
              ? Math.round((step.value / steps[0].value) * 100)
              : 0;
          return (
            <div key={step.label} className="flex items-center gap-3">
              <span className="text-muted-foreground w-20 shrink-0 text-xs">
                {step.label}
              </span>
              {/* The numbers sit beside the bar, never on it: light text on
                  the teal and blue fills was under 3:1 in dark mode, and
                  dark text on the indigo one under 4.5:1 in light mode. The
                  column is a fixed width so every bar keeps one scale. */}
              <div
                className="bg-muted h-7 min-w-0 flex-1 rounded-full"
                aria-hidden
              >
                <div
                  className={`h-7 rounded-full ${step.color} transition-[width] duration-500`}
                  style={{ width: `${pctOfMax}%` }}
                />
              </div>
              <span className="text-foreground w-28 shrink-0 text-end text-xs font-medium tabular-nums">
                {step.value.toLocaleString()}
                <span className="text-muted-foreground ms-1.5 font-normal">
                  ({pctOfSent}%)
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Recipients listed per page. The table used to load every row (with
 *  the full contact record) in one request — slow over the tunnel and
 *  silently capped at PostgREST's max-rows for large campaigns. */
const RECIPIENTS_PAGE_SIZE = 100;
/** A broadcast id; anything else is a stale or mistyped link. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Rows per request when paging through everything for the CSV export. */
const EXPORT_CHUNK = 1000;
/** Only the columns the table and the export read. */
const RECIPIENT_COLUMNS =
  'id, broadcast_id, contact_id, status, sent_at, delivered_at, read_at, error_message, created_at, reply_class, contact:contacts(id, name, phone)';

interface RecipientCounts {
  all: number;
  pending: number;
  failed: number;
}

const RECIPIENT_STATUSES: readonly RecipientStatus[] = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
];

function downloadBlob(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function BroadcastDetailPage() {
  const params = useParams();
  const router = useRouter();
  const t = useTranslations('Broadcasts.detail');
  const tStatus = useTranslations('Broadcasts.status');
  // Reuses the contacts list's pager strings rather than duplicating them.
  const tPager = useTranslations('Contacts.page');
  const tPaging = useTranslations('MeetingRoom.stage');
  const tReply = useTranslations('ReplyClasses');
  const failureWords = useFailureWords();
  const broadcastId = params.id as string;
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const { members } = useWorkspaceMembers();

  const [broadcast, setBroadcast] = useState<Broadcast | null>(null);
  /** Name of the follow-up flow (migration 054), when one is linked. */
  const [followUpFlow, setFollowUpFlow] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [recipients, setRecipients] = useState<BroadcastRecipient[]>([]);
  /** Rows matching the current status filter (the pager's total). */
  const [filteredTotal, setFilteredTotal] = useState(0);
  const [counts, setCounts] = useState<RecipientCounts>({
    all: 0,
    pending: 0,
    failed: 0,
  });
  const [recipientsLoading, setRecipientsLoading] = useState(true);
  const [page, setPage] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<RecipientStatus | 'all'>(
    'all'
  );
  /** The Replies card's class filter (migration 148); ANDed with status. */
  const [classFilter, setClassFilter] = useState<ReplyClassName | null>(null);
  const [recipientsError, setRecipientsError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resumingScope, setResumingScope] = useState<
    'pending' | 'failed' | null
  >(null);
  // Only the latest recipients request may commit — paging or switching
  // the filter quickly must not let a slower earlier page land last.
  const recipientsSeq = useRef(0);

  /** The broadcast (with its follow-up flow embedded) and the recipient
   *  counts the resume banner needs, all in one parallel round trip. */
  const fetchData = useCallback(async () => {
    // Say "not found" rather than show PostgREST's uuid cast error.
    if (!UUID_RE.test(broadcastId)) {
      setLoading(false);
      return;
    }
    try {
      const supabase = createClient();
      const recipientCount = (status?: RecipientStatus) => {
        let q = supabase
          .from('broadcast_recipients')
          .select('id', { count: 'exact', head: true })
          .eq('broadcast_id', broadcastId);
        if (status) q = q.eq('status', status);
        return q;
      };

      const [bcRes, allRes, pendingRes, failedRes] = await Promise.all([
        supabase
          .from('broadcasts')
          .select('*, follow_up_flow:flows!follow_up_flow_id(id, name)')
          .eq('id', broadcastId)
          .maybeSingle(),
        recipientCount(),
        recipientCount('pending'),
        // What Retry failed would take: an unconfirmed send is never
        // retried, so it must not light the button.
        recipientCount('failed').or(RESENDABLE_FILTER),
      ]);

      if (bcRes.error) throw bcRes.error;
      // Deleted, or not visible to this person: the not-found screen.
      if (!bcRes.data) return;
      const { follow_up_flow, ...bc } = bcRes.data as Broadcast & {
        follow_up_flow?:
          { id: string; name: string } | { id: string; name: string }[] | null;
      };
      setBroadcast(bc as Broadcast);
      const flow = Array.isArray(follow_up_flow)
        ? follow_up_flow[0]
        : follow_up_flow;
      setFollowUpFlow(bc.follow_up_flow_id && flow ? flow : null);

      const countError = allRes.error ?? pendingRes.error ?? failedRes.error;
      if (countError) throw countError;
      setCounts({
        all: allRes.count ?? 0,
        pending: pendingRes.count ?? 0,
        failed: failedRes.count ?? 0,
      });
      setError(null);
    } catch (err) {
      setError(failureWords(err, t('notFound')));
    } finally {
      setLoading(false);
    }
  }, [broadcastId, t, failureWords]);

  /** One page of the recipients table, filtered server-side. */
  const fetchRecipients = useCallback(async () => {
    const seq = ++recipientsSeq.current;
    if (!UUID_RE.test(broadcastId)) {
      setRecipientsLoading(false);
      return;
    }
    const supabase = createClient();
    const from = page * RECIPIENTS_PAGE_SIZE;
    let q = supabase
      .from('broadcast_recipients')
      .select(RECIPIENT_COLUMNS, { count: 'exact' })
      .eq('broadcast_id', broadcastId)
      .order('created_at', { ascending: false })
      // A campaign's rows share one created_at: the id keeps pages apart.
      .order('id', { ascending: true })
      .range(from, from + RECIPIENTS_PAGE_SIZE - 1);
    if (statusFilter !== 'all') q = q.eq('status', statusFilter);
    if (classFilter) q = q.eq('reply_class', classFilter);

    const { data, count, error: recsError } = await q;
    if (seq !== recipientsSeq.current) return; // superseded
    if (recsError) {
      setRecipientsError(recsError.message);
    } else {
      setRecipientsError(null);
      setRecipients((data ?? []) as unknown as BroadcastRecipient[]);
      setFilteredTotal(count ?? 0);
    }
    setRecipientsLoading(false);
  }, [broadcastId, page, statusFilter, classFilter]);

  const refreshAll = useCallback(
    () => Promise.all([fetchData(), fetchRecipients()]),
    [fetchData, fetchRecipients]
  );

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    fetchRecipients();
  }, [fetchRecipients]);

  // While it sends, and only while the tab is on screen.
  const isSending = broadcast?.status === 'sending';
  useEffect(() => {
    if (!isSending) return;
    const refresh = () => {
      if (document.visibilityState === 'visible') void refreshAll();
    };
    const timer = setInterval(refresh, POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [isSending, refreshAll]);

  function changeStatusFilter(next: RecipientStatus | 'all') {
    setStatusFilter(next);
    setPage(0);
  }

  function changeClassFilter(next: ReplyClassName | null) {
    setClassFilter(next);
    setPage(0);
  }

  /** Every recipient for the CSV, paged so a campaign past the
   *  max-rows cap exports completely. */
  async function loadAllRecipients(): Promise<BroadcastRecipient[]> {
    const supabase = createClient();
    const all: BroadcastRecipient[] = [];
    for (let from = 0; ; from += EXPORT_CHUNK) {
      const { data, error: expError } = await supabase
        .from('broadcast_recipients')
        .select(RECIPIENT_COLUMNS)
        .eq('broadcast_id', broadcastId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, from + EXPORT_CHUNK - 1);
      if (expError) throw expError;
      const rows = (data ?? []) as unknown as BroadcastRecipient[];
      all.push(...rows);
      if (rows.length < EXPORT_CHUNK) return all;
    }
  }

  async function handleExport() {
    if (!broadcast) return;
    setExporting(true);
    let allRecipients: BroadcastRecipient[];
    try {
      allRecipients = await loadAllRecipients();
    } catch (err) {
      console.error('[broadcasts] could not read the recipients:', err);
      toast.error(failureWords(err));
      return;
    } finally {
      setExporting(false);
    }
    const header = [
      t('table.contact'),
      t('table.phone'),
      t('table.status'),
      // Times as they happened here; the stored ones are UTC.
      `${t('table.sent')} (${CSV_TIME_ZONE})`,
      `${t('table.delivered')} (${CSV_TIME_ZONE})`,
      `${t('table.read')} (${CSV_TIME_ZONE})`,
      t('table.error'),
    ];
    const rows = allRecipients.map((r) => [
      r.contact?.name ?? '',
      r.contact?.phone ?? '',
      r.status,
      csvTime(r.sent_at),
      csvTime(r.delivered_at),
      csvTime(r.read_at),
      isUnconfirmedSend(r.error_message)
        ? r.status === 'failed'
          ? t('mayHaveBeenSent')
          : ''
        : (r.error_message ?? ''),
    ]);
    // The shared builder: every field quoted, formula starts neutralised.
    const csv = buildCsv(header, rows);
    const safeName = broadcast.name
      .replace(/[^a-z0-9-_]+/gi, '-')
      .toLowerCase();
    downloadBlob(`broadcast-${safeName}-${broadcastId.slice(0, 8)}.csv`, csv);
  }

  /**
   * Hand the leftovers to the server (issue #472).
   *
   * The wizard's send loop lives in the tab that started the campaign,
   * so navigating away strands the rest as 'pending' with the broadcast
   * stuck 'sending'. This is the recovery, and the same call retries
   * failed recipients.
   */
  async function handleResume(scope: 'pending' | 'failed') {
    setResumingScope(scope);
    try {
      const res = await fetch(
        `/api/whatsapp/broadcast/${encodeURIComponent(broadcastId)}/resume`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope,
            resume_stopped: broadcast?.status === 'stopped',
          }),
        }
      );
      const payload = await res.json().catch(() => ({}));

      if (!res.ok) {
        toast.error(
          t('toastResumeFailed', {
            error: failureWords(new RequestError(res.status, payload)),
          })
        );
        return;
      }

      toast.success(
        payload.remaining > 0
          ? t('toastResumeStartedCapped', {
              count: payload.resuming,
              remaining: payload.remaining,
            })
          : t('toastResumeStarted', { count: payload.resuming })
      );
      // Delivery runs server-side after the 202, so the counts here are
      // a snapshot — reload to pick up the first of it.
      await refreshAll();
    } catch (err) {
      toast.error(
        t('toastResumeFailed', {
          error: failureWords(err),
        })
      );
    } finally {
      setResumingScope(null);
    }
  }

  async function handleStop() {
    setStopping(true);
    const { data, error: stopErr } = await createClient().rpc(
      'broadcast_stop',
      { p_broadcast: broadcastId }
    );
    setStopping(false);
    setConfirmStop(false);
    if (stopErr) {
      toast.error(t('toastFailedStop', { error: stopErr.message }));
    } else {
      const { sent, remaining } = data as { sent: number; remaining: number };
      toast.success(t('toastStopped', { sent, remaining }));
    }
    await refreshAll();
  }

  async function handleDelete() {
    setDeleting(true);
    const supabase = createClient();
    // broadcast_recipients cascades on broadcasts.id (migration 001), so a
    // single delete is sufficient — the aggregate trigger in migration 003
    // is defined on broadcast_recipients but fires only on its own row
    // changes, not on a cascaded drop of the parent row.
    const { error: delErr } = await supabase
      .from('broadcasts')
      .delete()
      .eq('id', broadcastId);
    setDeleting(false);
    if (delErr) {
      toast.error(t('toastFailedDelete', { error: delErr.message }));
      return;
    }
    toast.success(t('toastDeleted'));
    router.push('/broadcasts');
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="text-primary h-6 w-6 animate-spin" />
      </div>
    );
  }

  // A later failed read keeps what is on screen, with a retry above it.
  const loadError = error ?? recipientsError;

  if (!broadcast) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-destructive text-sm">{error ?? t('notFound')}</p>
        {error && (
          <Button onClick={() => void refreshAll()}>{t('retry')}</Button>
        )}
        <Button variant="outline" onClick={() => router.push('/broadcasts')}>
          {t('backToBroadcasts')}
        </Button>
      </div>
    );
  }

  const status = getBroadcastStatus(broadcast.status);

  const pendingCount = counts.pending;
  const retryableCount = counts.failed;
  const totalPages = Math.ceil(filteredTotal / RECIPIENTS_PAGE_SIZE);
  // The class filter is applied server-side; re-applied here so a page
  // fetched before the filter changed never shows unmatched rows.
  const visibleRecipients = recipients.filter((r) =>
    matchesReplyClassFilter(r, classFilter)
  );
  // A campaign whose tab went away sits in 'sending' with recipients
  // still pending and nothing left to move them. Name that state rather
  // than leaving a permanently pulsing "sending" badge.
  const isStalled = broadcast.status === 'sending' && pendingCount > 0;
  const isStopped = broadcast.status === 'stopped';
  // Named only while they can still take chats: a deactivated member's
  // profile stays in the list, but the database assigns to live staff
  // only (migration 404), so the line would no longer be true.
  const replyAssigneeName =
    replyAssigneeOptions(members).find(
      (o) => o.userId === broadcast.reply_assignee_id
    )?.name ?? null;
  const canStop =
    broadcast.status === 'sending' || broadcast.status === 'scheduled';

  const funnelSteps: FunnelStep[] = [
    {
      label: t('stats.sent'),
      value: broadcast.sent_count,
      color: 'bg-primary',
    },
    {
      label: t('stats.delivered'),
      value: broadcast.delivered_count,
      color: 'bg-teal-500',
    },
    {
      label: t('stats.read'),
      value: broadcast.read_count,
      color: 'bg-blue-500',
    },
    {
      label: t('stats.replied'),
      value: broadcast.replied_count,
      color: 'bg-indigo-500',
    },
  ];

  return (
    <div className="space-y-6">
      {loadError && (
        <div className="border-destructive/30 bg-destructive-soft flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2 text-sm">
          <span className="text-destructive">
            {t('refreshFailed', { error: loadError })}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshAll()}
            className="h-7"
          >
            {t('retry')}
          </Button>
        </div>
      )}
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-4">
          <BackLink
            fallbackHref="/broadcasts"
            iconOnly
            iconClassName="h-4 w-4"
            className={cn(
              buttonVariants({ variant: 'outline', size: 'icon' }),
              'border-border'
            )}
          />
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-foreground text-2xl font-bold">
                {broadcast.name}
              </h1>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${status.classes}`}
              >
                {tStatus(status.label)}
              </span>
            </div>
            <div className="text-muted-foreground mt-1 flex items-center gap-3 text-sm">
              <span>{t('template', { name: broadcast.template_name })}</span>
              <span>-</span>
              <span>
                {t('createdAt', {
                  date: new Date(broadcast.created_at).toLocaleDateString(),
                })}
              </span>
            </div>
          </div>
        </div>

        {/* Delete — inline-confirm pattern matches the pipeline-settings
            "Delete Pipeline" flow. Mid-send broadcasts can't be deleted
            because orphaning in-flight Meta messages would leave the
            funnel inconsistent. */}
        {canStop && confirmStop ? (
          <div className="border-warning/30 bg-warning-soft flex flex-wrap items-center gap-2 rounded-md border px-3 py-1.5 text-sm">
            <span className="text-foreground">{t('stopPrompt')}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmStop(false)}
              disabled={stopping}
              className="h-7"
            >
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              onClick={handleStop}
              disabled={stopping}
              className="h-7"
            >
              {t('stop')}
            </Button>
          </div>
        ) : canStop ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setConfirmStop(true)}
          >
            {t('stop')}
          </Button>
        ) : null}
        {confirmDelete ? (
          <div className="border-destructive/30 bg-destructive-soft flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm">
            <span className="text-destructive">{t('deletePrompt')}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmDelete(false)}
              disabled={deleting}
              className="border-border text-muted-foreground hover:bg-muted h-7 bg-transparent"
            >
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              onClick={handleDelete}
              disabled={deleting}
              className="bg-destructive hover:bg-destructive/90 h-7 text-white disabled:opacity-50"
            >
              {deleting ? t('deleting') : t('confirm')}
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={broadcast.status === 'sending'}
            onClick={() => setConfirmDelete(true)}
            title={
              broadcast.status === 'sending'
                ? t('cannotDeleteSending')
                : t('deleteHover')
            }
            className="border-destructive/30 text-destructive hover:bg-destructive-soft bg-transparent disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('delete')}
          </Button>
        )}
      </div>

      {/* Scheduled (migration 053): the cron sends it when due. "Send
          now" is the same server-side pass a resume runs — it ignores
          the appointment and delivers the pending rows immediately, but
          not inside the campaign's quiet hours. */}
      {broadcast.status === 'scheduled' && (
        <div className="border-info/30 bg-info-soft flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
          <div className="flex items-start gap-3 text-sm">
            <CalendarClock className="text-info mt-0.5 h-4 w-4" />
            <div>
              <p className="text-foreground font-medium">
                {t('scheduledTitle', {
                  when: broadcast.scheduled_at
                    ? new Date(broadcast.scheduled_at).toLocaleString()
                    : '—',
                })}
              </p>
              <p className="text-muted-foreground mt-0.5">
                {broadcast.quiet_hours
                  ? t('scheduledHintQuiet', {
                      start: broadcast.quiet_hours.start,
                      end: broadcast.quiet_hours.end,
                      tz: broadcast.quiet_hours.tz,
                    })
                  : t('scheduledHint')}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            onClick={() => handleResume('pending')}
            disabled={resumingScope !== null || pendingCount === 0}
          >
            {resumingScope === 'pending' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            {t('sendScheduledNow')}
          </Button>
        </div>
      )}

      {/* Follow-up flow (migration 054): what a reply starts. */}
      {followUpFlow && (
        <div className="border-border bg-card flex flex-wrap items-center gap-3 rounded-xl border p-4 text-sm">
          <Workflow className="text-primary h-4 w-4" />
          <p className="text-muted-foreground">
            {t.rich('followUpFlow', {
              name: followUpFlow.name,
              link: (chunks) => (
                <Link
                  href={`/flows/${followUpFlow.id}`}
                  className="text-foreground font-medium underline-offset-4 hover:underline"
                >
                  {chunks}
                </Link>
              ),
            })}
          </p>
        </div>
      )}

      {/* Who gets the replies (migration 404). Nothing once the person
          was deactivated or made a viewer: replies no longer go to them. */}
      {replyAssigneeName && (
        <div className="border-border bg-card flex flex-wrap items-center gap-3 rounded-xl border p-4 text-sm">
          <UserCheck className="text-primary h-4 w-4" />
          <p className="text-muted-foreground">
            {t('replyAssignee', { name: replyAssigneeName })}
          </p>
        </div>
      )}

      {/* Resume / retry (issue #472). Only rendered when there is
          actually something outstanding — and not for a scheduled
          campaign, whose pending rows are the appointment, not a stall. */}
      {broadcast.status !== 'scheduled' &&
        (pendingCount > 0 || (retryableCount > 0 && !isStopped)) && (
          <div className="border-border bg-card flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
            <div className="text-sm">
              <p className="text-foreground font-medium">
                {isStopped
                  ? t('stoppedTitle')
                  : isStalled
                    ? t('resumeStalledTitle')
                    : t('resumeTitle')}
              </p>
              <p className="text-muted-foreground mt-0.5">
                {isStopped
                  ? t('stoppedHint', { count: pendingCount })
                  : isStalled
                    ? t('resumeStalledHint', { count: pendingCount })
                    : t('resumeHint', { count: retryableCount })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {pendingCount > 0 && (
                <Button
                  size="sm"
                  onClick={() => handleResume('pending')}
                  disabled={resumingScope !== null}
                >
                  {resumingScope === 'pending' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <PlayCircle className="h-3.5 w-3.5" />
                  )}
                  {t('resumePending', { count: pendingCount })}
                </Button>
              )}
              {retryableCount > 0 && !isStopped && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleResume('failed')}
                  disabled={resumingScope !== null}
                  className="border-border text-muted-foreground hover:bg-muted"
                >
                  {resumingScope === 'failed' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}
                  {t('retryFailed', { count: retryableCount })}
                </Button>
              )}
            </div>
          </div>
        )}

      {/* Stats — 6 cards: Total / Sent / Delivered / Read / Replied / Failed */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard
          label={t('stats.totalRecipients')}
          value={broadcast.total_recipients}
          total={broadcast.total_recipients}
          icon={<Users className="h-4 w-4" />}
          color="bg-muted text-muted-foreground"
        />
        <StatCard
          label={t('stats.sent')}
          value={broadcast.sent_count}
          total={broadcast.total_recipients}
          icon={<Send className="h-4 w-4" />}
          color="bg-primary/10 text-primary"
        />
        <StatCard
          label={t('stats.delivered')}
          value={broadcast.delivered_count}
          total={broadcast.total_recipients}
          icon={<CheckCheck className="h-4 w-4" />}
          color="bg-teal-500/10 text-teal-600 dark:text-teal-400"
        />
        <StatCard
          label={t('stats.read')}
          value={broadcast.read_count}
          total={broadcast.total_recipients}
          icon={<Eye className="h-4 w-4" />}
          color="bg-blue-500/10 text-blue-600 dark:text-blue-400"
        />
        <StatCard
          label={t('stats.replied')}
          value={broadcast.replied_count}
          total={broadcast.total_recipients}
          icon={<MessageCircle className="h-4 w-4" />}
          color="bg-indigo-500/10 text-indigo-600 dark:text-indigo-400"
        />
        <StatCard
          label={t('stats.failed')}
          value={broadcast.failed_count}
          total={broadcast.total_recipients}
          icon={<AlertCircle className="h-4 w-4" />}
          color="bg-destructive-soft text-destructive"
        />
      </div>

      <FunnelChart steps={funnelSteps} />

      <ReplyClassesCard
        broadcastId={broadcastId}
        selected={classFilter}
        onSelect={changeClassFilter}
        onSorted={fetchRecipients}
      />

      {/* Recipients Table */}
      <div className="border-border bg-card rounded-xl border">
        <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <h2 className="text-foreground text-sm font-medium">
            {statusFilter !== 'all' || classFilter
              ? t('recipientsHeader', {
                  filtered: filteredTotal,
                  total: counts.all,
                })
              : t('recipientsHeaderAll', { total: counts.all })}
          </h2>
          <div className="flex items-center gap-2">
            {classFilter && (
              <button
                type="button"
                onClick={() => changeClassFilter(null)}
                aria-label={tReply('clear')}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${REPLY_CLASS_TONE[classFilter].chip}`}
              >
                {tReply('filterChip', {
                  label: tReply(REPLY_CLASS_LABEL_KEY[classFilter]),
                })}
                <X className="h-3 w-3" />
              </button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="sm"
                    className="border-border text-muted-foreground hover:bg-muted"
                  />
                }
              >
                <Filter className="h-3.5 w-3.5" />
                {statusFilter === 'all'
                  ? t('allStatuses')
                  : tStatus(getRecipientStatus(statusFilter).label)}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="border-border bg-popover">
                <DropdownMenuItem
                  onClick={() => changeStatusFilter('all')}
                  className={
                    statusFilter === 'all'
                      ? 'text-primary'
                      : 'text-popover-foreground'
                  }
                >
                  {t('allStatuses')}
                </DropdownMenuItem>
                {RECIPIENT_STATUSES.map((s) => (
                  <DropdownMenuItem
                    key={s}
                    onClick={() => changeStatusFilter(s)}
                    className={
                      statusFilter === s
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    }
                  >
                    {tStatus(getRecipientStatus(s).label)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              variant="outline"
              size="sm"
              onClick={handleExport}
              disabled={counts.all === 0 || exporting}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {exporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {t('exportCsv')}
            </Button>
          </div>
        </div>

        {visibleRecipients.length === 0 ? (
          <div className="flex h-32 items-center justify-center">
            {recipientsLoading ? (
              <Loader2 className="text-primary h-5 w-5 animate-spin" />
            ) : (
              <p className="text-muted-foreground text-sm">
                {counts.all === 0 ? t('noRecipients') : t('noRecipientsFilter')}
              </p>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="text-muted-foreground">
                    {t('table.contact')}
                  </TableHead>
                  <TableHead className="text-muted-foreground">
                    {t('table.phone')}
                  </TableHead>
                  <TableHead className="text-muted-foreground">
                    {t('table.status')}
                  </TableHead>
                  <TableHead className="text-muted-foreground">
                    {t('table.sent')}
                  </TableHead>
                  <TableHead className="text-muted-foreground">
                    {t('table.delivered')}
                  </TableHead>
                  <TableHead className="text-muted-foreground">
                    {t('table.read')}
                  </TableHead>
                  <TableHead className="text-muted-foreground">
                    {t('table.error')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleRecipients.map((recipient) => {
                  const rStatus = getRecipientStatus(recipient.status);
                  const rClass = isReplyClass(recipient.reply_class)
                    ? recipient.reply_class
                    : null;
                  return (
                    <TableRow key={recipient.id} className="border-border">
                      <TableCell className="text-foreground font-medium">
                        {recipient.contact?.name ?? 'Unknown'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.contact?.phone ?? '-'}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${rStatus.classes}`}
                        >
                          {tStatus(rStatus.label)}
                        </span>
                        {rClass && (
                          <span
                            className={`ms-1.5 inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${REPLY_CLASS_TONE[rClass].chip}`}
                          >
                            {tReply(REPLY_CLASS_LABEL_KEY[rClass])}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.sent_at
                          ? new Date(recipient.sent_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.delivered_at
                          ? new Date(recipient.delivered_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.read_at
                          ? new Date(recipient.read_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-destructive max-w-xs truncate text-xs">
                        {isUnconfirmedSend(recipient.error_message)
                          ? // Also the mark a pending row carries while it
                            // is being sent, which is not news yet.
                            recipient.status === 'failed'
                            ? t('mayHaveBeenSent')
                            : '-'
                          : (recipient.error_message ?? '-')}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}

        {totalPages > 1 && (
          <div className="border-border flex items-center justify-between border-t px-4 py-3">
            <p className="text-muted-foreground text-xs">
              {tPager('showingPagination', {
                start: page * RECIPIENTS_PAGE_SIZE + 1,
                end: Math.min((page + 1) * RECIPIENTS_PAGE_SIZE, filteredTotal),
                total: filteredTotal,
              })}
            </p>
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={tPaging('prevPage')}
                disabled={page === 0}
                onClick={() => setPage((p) => p - 1)}
                className="border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
              >
                <ChevronLeft className="size-4 rtl:rotate-180" />
              </Button>
              <span className="text-muted-foreground px-2 text-xs">
                {tPager('pageCount', { page: page + 1, total: totalPages })}
              </span>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={tPaging('nextPage')}
                disabled={page >= totalPages - 1}
                onClick={() => setPage((p) => p + 1)}
                className="border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
              >
                <ChevronRight className="size-4 rtl:rotate-180" />
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
