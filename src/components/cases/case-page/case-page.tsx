'use client';

import { CaseRefTag } from '@/components/cases/case-ref-tag';
import { NotFundedTag } from '@/components/submission-groups/not-funded-tag';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useStageLabel } from '@/hooks/use-stage-label';
import { BackLink } from '@/components/layout/back-link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import {
  ArrowRightLeft,
  Briefcase,
  Copy,
  ExternalLink,
  FileQuestion,
  Hand,
  AlarmClock,
  AlarmClockOff,
  Lock,
  MessageSquareText,
  MessagesSquare,
  Pencil,
  UserRoundCog,
} from 'lucide-react';
import { toast } from 'sonner';

import { copyWithToast } from '@/components/context-menu/app-context-menu';
import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useBrainNav } from '@/hooks/use-brain-nav';
import { usePageVisible } from '@/hooks/use-page-visible';
import {
  caseAwayStep,
  caseLocks,
  caseTabDisabled,
  canTakeOver,
  docRequestKey,
  isSnoozed,
  requestedRecently,
  parseCaseDetail,
  reasonOwed,
  snoozeErrorKey,
  resolveCaseTab,
  runningTimers,
  TAKEOVER_TEMPLATE_APPROVED,
  takeoverNotApproved,
  unsnoozeAlreadyDone,
  visibleCaseTabs,
  type CaseAway,
  type CaseDetail,
  type CaseTab,
  type CaseTabProps,
} from '@/lib/cases/case-page';
import {
  caseNotFunded,
  caseStatusView,
  contactPersonLine,
  formatAed,
} from '@/lib/cases/ui';
import { canSnoozeCase } from '@/lib/cases/views-ui';
import { captionCodeOf } from '@/lib/desk/case-number';
import { foldHidden } from '@/lib/members/person-name';
import { cn } from '@/lib/utils';

import { ApplyMacroMenu } from './apply-macro-menu';
import { CaseAssistantButton } from './case-assistant';
import { AuditTab } from './audit-tab';
import { BrainTab } from './brain-tab';
import { BankContactsTab } from './bank-contacts-tab';
import {
  EditDetailsDialog,
  MoveStageDialog,
  ReassignDialog,
  sendCaseRequest,
} from './case-dialogs';
import { ConversationTab } from './conversation-tab';
import { DocumentsTab } from './documents-tab';
import { FundingReminders } from './funding-reminders';
import { MemoryTab } from './memory-tab';
import { NotesTab } from './notes-tab';
import { OverviewTab } from './overview-tab';
import { SlaChip } from './sla-chip';
import { SnoozeDialog } from './snooze-dialog';
import { CaseActionsContext, CaseRefreshContext } from './tab-kit';
import { TasksTab } from './tasks-tab';
import { TimelineTab } from './timeline-tab';
import { useNoteDrafts } from './use-note-drafts';

/** Matches the presence TTL's spirit: others show within one poll. */
const PRESENCE_POLL_MS = 20_000;

type State = 'loading' | 'ok' | 'gone' | 'forbidden' | 'error';
type Open = 'move' | 'edit' | 'reassign' | 'docs' | 'snooze' | 'reason' | null;

const TAB_BODY: Record<
  Exclude<CaseTab, 'notes'>,
  (p: CaseTabProps) => React.ReactNode
> = {
  overview: OverviewTab,
  timeline: TimelineTab,
  conversation: ConversationTab,
  tasks: TasksTab,
  documents: DocumentsTab,
  'bank-contacts': BankContactsTab,
  memory: MemoryTab,
  brain: BrainTab,
  audit: AuditTab,
};

/** A labelled identifier with its own Copy button. */
function CopyableId({ label, value }: { label: string; value: string }) {
  const t = useTranslations('CasePage.numbers');
  return (
    <span className="flex items-center gap-1.5 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <code className="bg-muted rounded px-1.5 py-0.5 font-mono text-xs">
        {value}
      </code>
      <Button
        type="button"
        variant="outline"
        size="xs"
        aria-label={t('copyLabel', { what: label })}
        onClick={() =>
          void copyWithToast(value, {
            copied: t('copied', { what: label }),
            failed: t('copyFailed'),
          })
        }
      >
        <Copy className="size-3" aria-hidden />
        {t('copy')}
      </Button>
    </span>
  );
}

/** /cases/[id] — header, actions, and the Overview plus the case's tabs. */
export function CasePage({ caseId }: { caseId: string }) {
  const t = useTranslations('CasePage');
  const ts = useTranslations('CaseSnooze');
  const showStage = useStageLabel();
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { members, nameOf } = useWorkspaceMembers();
  const [state, setState] = useState<State>('loading');
  const [detail, setDetail] = useState<CaseDetail | null>(null);
  const [open, setOpen] = useState<Open>(null);
  // Here, not in the tab: the text must survive a change of tab.
  const noteDraft = useNoteDrafts(caseId);
  const [recentRequest, setRecentRequest] =
    useState<ReturnType<typeof requestedRecently>>(null);
  const [acting, setActing] = useState(false);
  const [viewers, setViewers] = useState<string[]>([]);
  const mounted = useRef(true);
  const seq = useRef(0);
  const away = useRef<CaseAway>({ hiddenAt: null, stale: false });
  const visible = usePageVisible();
  const dialogOpen = open !== null || recentRequest !== null;

  const reload = useCallback(async () => {
    // An older reload answering after a newer one must not overwrite it.
    const mine = ++seq.current;
    away.current.stale = false;
    const current = () => mounted.current && mine === seq.current;
    try {
      const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}`, {
        cache: 'no-store',
      });
      if (!current()) return;
      if (res.status === 404) return setState('gone');
      if (res.status === 403) return setState('forbidden');
      if (!res.ok) throw new Error(String(res.status));
      const parsed = parseCaseDetail(await res.json());
      if (!parsed) throw new Error('shape');
      if (!current()) return;
      setDetail(parsed);
      setState('ok');
    } catch {
      // Keep what is on screen on a failed refresh; fail only a first load.
      if (current()) setState((s) => (s === 'ok' ? s : 'error'));
    }
  }, [caseId]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  // Back after a while: read the case again, once no dialog is open.
  useEffect(() => {
    const step = caseAwayStep(away.current, {
      visible,
      dialogOpen,
      at: Date.now(),
    });
    away.current = { hiddenAt: step.hiddenAt, stale: step.stale };
    if (step.reload) void reload();
  }, [visible, dialogOpen, reload]);

  // "Also viewing": a hint only, polled while the tab is visible; a
  // failure just leaves the line out.
  useEffect(() => {
    if (state !== 'ok') return;
    let cancelled = false;
    const touch = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const res = await fetch(
          `/api/cases/${encodeURIComponent(caseId)}/presence`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ state: 'viewing' }),
          }
        );
        const json = (await res.json().catch(() => null)) as {
          viewers?: unknown;
        } | null;
        if (!cancelled && res.ok && Array.isArray(json?.viewers))
          setViewers(
            json.viewers.filter((v): v is string => typeof v === 'string')
          );
      } catch {
        /* presence is best-effort */
      }
    };
    void touch();
    const timer = setInterval(() => void touch(), PRESENCE_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void touch();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [caseId, state]);

  const canSeeAudit = detail?.permissions.canSeeAudit ?? false;
  const isLead = detail?.case.isLead ?? false;
  const brainOn = useBrainNav();
  const activeTab = resolveCaseTab(
    searchParams.get('tab'),
    canSeeAudit,
    isLead,
    brainOn
  );
  const changeTab = (next: unknown) => {
    const tab = resolveCaseTab(String(next), canSeeAudit, isLead, brainOn);
    const url = new URL(window.location.href);
    if (tab === 'overview') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    router.replace(`${url.pathname}${url.search}`, { scroll: false });
  };

  const requestDocs = async (force = false) => {
    setOpen(null);
    setRecentRequest(null);
    setActing(true);
    const r = await sendCaseRequest(
      `/api/cases/${encodeURIComponent(caseId)}/documents/request`,
      'POST',
      force ? { force: true } : undefined
    );
    setActing(false);
    if (r.ok) {
      const res = r.json as { recorded?: boolean } | null;
      if (res?.recorded === false) toast.warning(t('docs.sentNotRecorded'));
      else toast.success(t('docs.sent'));
      void reload();
      return;
    }
    const recent = requestedRecently(r.status, r.json);
    if (recent) {
      setRecentRequest(recent);
      return;
    }
    const res = r.json as { code?: unknown; refusal?: unknown } | null;
    const key = docRequestKey(r.status, res?.code, res?.refusal);
    if (key === 'nothingMissing') toast.info(t(`docs.${key}`));
    else if (key === 'unconfirmed') toast.warning(t(`docs.${key}`));
    else toast.error(t(`docs.${key}`));
  };

  // Kept for when the hand-over template is approved; the button stays
  // disabled until TAKEOVER_TEMPLATE_APPROVED is flipped.
  const takeOver = async () => {
    setActing(true);
    const r = await sendCaseRequest(
      `/api/cases/${encodeURIComponent(caseId)}/takeover`,
      'POST'
    );
    setActing(false);
    if (r.ok) {
      toast.success(t('takeover.done'));
      void reload();
    } else if (
      takeoverNotApproved(r.status, (r.json as { code?: unknown } | null)?.code)
    ) {
      toast.info(t('takeover.awaiting'));
    } else toast.error(t('takeover.failed'));
  };

  const unsnooze = async () => {
    setActing(true);
    const r = await sendCaseRequest(
      `/api/cases/${encodeURIComponent(caseId)}/unsnooze`,
      'POST'
    );
    setActing(false);
    if (r.ok) toast.success(ts('unsnoozed'));
    else if (!unsnoozeAlreadyDone(r.status))
      toast.error(
        ts(
          `errors.${snoozeErrorKey(
            r.status,
            (r.json as { code?: unknown } | null)?.code
          )}`
        )
      );
    // 422 is "not snoozed" (it ended, or someone lifted it): just refresh.
    void reload();
  };

  const back = (
    <BackLink
      fallbackHref="/cases"
      fallbackLabel={t('back')}
      iconOnly
      className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })}
    />
  );

  if (state === 'loading') {
    return (
      // The page's own shape (header, tabs, three cards), so nothing jumps
      // when the case arrives.
      <div className="flex flex-col gap-3" aria-busy="true">
        <div className="bg-card space-y-3 rounded-lg border p-3 sm:p-4">
          <div className="flex items-start gap-3">
            <span className="bg-muted size-8 shrink-0 animate-pulse rounded-md" />
            <div className="min-w-0 flex-1 space-y-2">
              <span className="bg-muted block h-5 w-56 max-w-full animate-pulse rounded" />
              <span className="bg-muted block h-3 w-80 max-w-full animate-pulse rounded" />
              <span className="bg-muted block h-3 w-40 animate-pulse rounded" />
            </div>
          </div>
          <div className="flex gap-1.5">
            {[0, 1, 2, 3].map((i) => (
              <span
                key={i}
                className="bg-muted h-7 w-24 animate-pulse rounded-md"
              />
            ))}
          </div>
        </div>
        <span className="bg-muted block h-9 w-full max-w-xl animate-pulse rounded-lg" />
        <div className="grid gap-4 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="bg-card block h-32 animate-pulse rounded-lg border"
            />
          ))}
        </div>
      </div>
    );
  }

  if (state !== 'ok' || !detail) {
    return (
      <div className="flex flex-col items-start gap-3">
        <BackLink
          fallbackHref="/cases"
          fallbackLabel={t('back')}
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
        />
        <p className="text-muted-foreground text-sm">
          {state === 'gone'
            ? t('notFound')
            : state === 'forbidden'
              ? t('forbidden')
              : t('loadFailed')}
        </p>
        {state === 'error' && (
          <Button variant="outline" size="sm" onClick={() => void reload()}>
            {t('retry')}
          </Button>
        )}
      </div>
    );
  }

  const c = detail.case;
  const { canWrite, canReassign } = detail.permissions;
  const closed = c.closedAt !== null;
  const person = (id: string | null) =>
    id ? (nameOf(id) ?? t('unknownPerson')) : t('nobody');
  const dateLabel = (iso: string | null) =>
    iso && !Number.isNaN(new Date(iso).getTime())
      ? new Intl.DateTimeFormat(locale, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(new Date(iso))
      : null;
  const amount =
    c.amount !== null && c.amount !== '' ? formatAed(c.amount, locale) : null;
  const due = dateLabel(c.dueAt);
  const timers = runningTimers(detail.timers);
  const others = foldHidden(viewers, nameOf).map(
    ({ ids, name }) => name ?? t('colleagues', { count: ids.length })
  );
  const noWrite = t('gate.write');
  const closedGate = t('gate.closed');
  const noGroup = t('gate.noGroup');
  const locks = caseLocks(detail);
  const compassGate = t('gate.compass');
  const synced = dateLabel(c.externalChangedAt);
  // 185: shown to the roles that may snooze, on an open case only.
  const showSnooze = canSnoozeCase(detail.role) && !closed;
  const snoozed = isSnoozed(detail.snoozedUntil, new Date());
  const snoozedLabel = snoozed ? dateLabel(detail.snoozedUntil) : null;
  const owedReason = reasonOwed(detail);
  const tabProps: CaseTabProps = {
    caseId,
    detail,
    onChanged: () => void reload(),
  };
  // The same gates as the header's buttons: a tab offers an action in
  // place only when the button above would take it.
  const moveBlocked = !canWrite || closed || acting || locks.stage;
  const docsBlocked = !canWrite || closed || acting || c.isLead;
  const actions = {
    moveStage: moveBlocked ? undefined : () => setOpen('move'),
    requestDocs: docsBlocked ? undefined : () => setOpen('docs'),
  };
  const title = c.contactName || c.submissionRef || t('untitled');
  const contactPerson = contactPersonLine(c.contactName, c.contactOwnName);

  return (
    // No padding of its own: the dashboard shell pads every page, and a
    // second layer set the case in from the list it was opened from.
    <div className="flex h-full min-h-0 flex-col gap-3">
      {detail.locked && (
        <div
          role="note"
          className="bg-info-soft border-info/30 flex flex-wrap items-start gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-sm"
        >
          <Lock className="text-info mt-0.5 size-4 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-info font-medium">{t('compass.title')}</p>
            <p className="text-muted-foreground text-xs">
              {t('compass.body')}
              {synced ? ` · ${t('compass.synced', { time: synced })}` : ''}
            </p>
          </div>
          {c.externalUrl && (
            <a
              href={c.externalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-info inline-flex items-center gap-1 text-xs font-medium hover:underline"
            >
              {t('compass.open')}
              <ExternalLink className="size-3.5" aria-hidden />
            </a>
          )}
        </div>
      )}
      <header className="bg-card flex flex-col gap-3 rounded-lg border p-3 sm:p-4">
        <div className="flex items-start gap-3">
          {back}
          <span className="bg-wa-green/15 text-wa-green hidden size-12 shrink-0 items-center justify-center rounded-full sm:flex">
            <Briefcase className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-base font-semibold sm:text-lg">
                {c.contactId && c.contactName ? (
                  <Link
                    href={`/contacts/${c.contactId}`}
                    className="hover:underline"
                  >
                    {c.contactName}
                  </Link>
                ) : (
                  title
                )}
              </h1>
              <CaseRefTag
                refNumber={c.refNumber}
                className="me-0 px-1.5 py-0.5 text-xs"
              />
              <span
                className={cn(
                  'inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-medium',
                  caseStatusView(c, showStage).chipClass
                )}
              >
                {caseStatusView(c, showStage).text}
              </span>
              {caseNotFunded(c) && (
                <NotFundedTag className="px-2.5 py-0.5 text-xs" />
              )}
              {closed && (
                <Badge variant="outline">
                  {c.outcome
                    ? t('closedWith', { outcome: c.outcome })
                    : t('closed')}
                </Badge>
              )}
              {/* As in the list: low and normal stay quiet. */}
              {(c.priority === 'urgent' || c.priority === 'high') && (
                <Badge variant="destructive">
                  {t(`priority.${c.priority}`)}
                </Badge>
              )}
            </div>
            {contactPerson && (
              <p className="mt-0.5 text-sm">
                {t('contactPerson', { name: contactPerson })}
              </p>
            )}
            <p className="text-muted-foreground mt-0.5 text-xs">
              {[
                c.submissionRef ? t('ref', { ref: c.submissionRef }) : null,
                c.bankName ?? c.bankCode,
                c.product,
                amount,
                due ? t('due', { when: due }) : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            {c.caseNumber && (
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
                <CopyableId
                  label={t('numbers.caseNumber')}
                  value={c.caseNumber}
                />
                {captionCodeOf(c.caseNumber) && (
                  <CopyableId
                    label={t('numbers.caption')}
                    value={captionCodeOf(c.caseNumber)!}
                  />
                )}
              </div>
            )}
            <p className="text-muted-foreground mt-0.5 text-xs">
              {c.coordinatorId
                ? t('people', {
                    agent: person(c.agentId),
                    coordinator: person(c.coordinatorId),
                  })
                : t('peopleAgent', { agent: person(c.agentId) })}
            </p>
            {(timers.length > 0 || c.groupId) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {timers.map((tm, i) => (
                  <SlaChip
                    key={`${tm.timer}-${i}`}
                    state={tm.state}
                    label={
                      t.has(`timers.${tm.timer}`)
                        ? t(`timers.${tm.timer}`)
                        : tm.timer
                    }
                  />
                ))}
                {c.groupId && (
                  <Link
                    href={`/submission-groups/${c.groupId}`}
                    className="text-primary inline-flex items-center gap-1 text-xs hover:underline"
                  >
                    <MessagesSquare className="size-3.5" aria-hidden />
                    {t('group')}
                  </Link>
                )}
              </div>
            )}
            {c.isLead && (
              <p
                role="note"
                className="bg-info-soft text-muted-foreground border-info/30 mt-1.5 rounded-md border px-2 py-1 text-xs"
              >
                <span className="text-foreground font-medium">
                  {t('lead.banner')}
                </span>
                {c.leadSource
                  ? ` · ${t('lead.source', { source: c.leadSource })}`
                  : ''}
              </p>
            )}
            {closed && c.outcome && detail.outcomeReason && (
              <p className="text-muted-foreground mt-1 text-xs">
                {t('reasonLine', {
                  reason: t.has(`reasons.${detail.outcomeReason.reasonCode}`)
                    ? t(`reasons.${detail.outcomeReason.reasonCode}`)
                    : detail.outcomeReason.reasonCode,
                })}
                {detail.outcomeReason.reasonText
                  ? ` — ${detail.outcomeReason.reasonText}`
                  : ''}
              </p>
            )}
            {caseNotFunded(c) && (
              <FundingReminders key={c.id} caseId={c.id} refreshKey={detail} />
            )}
            {showSnooze && snoozedLabel && (
              <p
                role="status"
                className="text-info mt-1 inline-flex items-center gap-1 text-xs font-medium"
              >
                <AlarmClock className="size-3.5" aria-hidden />
                {ts('snoozedUntil', { when: snoozedLabel })}
              </p>
            )}
            {others.length > 0 && (
              <p className="text-muted-foreground mt-1 text-xs" role="status">
                {t('alsoViewing', { names: others.join(', ') })}
              </p>
            )}
          </div>
        </div>

        {/* One row that scrolls sideways on a phone (as the tabs below),
            not three rows of buttons above the case's content. */}
        <div className="-mx-3 flex gap-1.5 overflow-x-auto px-3 pb-0.5 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0 [&>*]:shrink-0">
          {/* The page's main action: what moves a case along. */}
          <GatedButton
            size="sm"
            disabled={moveBlocked}
            title={
              !canWrite
                ? noWrite
                : closed
                  ? closedGate
                  : locks.stage
                    ? compassGate
                    : undefined
            }
            onClick={() => setOpen('move')}
          >
            <ArrowRightLeft className="size-4" aria-hidden />
            {t('actions.move')}
          </GatedButton>
          <GatedButton
            size="sm"
            variant="outline"
            disabled={!canWrite || closed || acting}
            title={!canWrite ? noWrite : closed ? closedGate : undefined}
            onClick={() => setOpen('edit')}
          >
            <Pencil className="size-4" aria-hidden />
            {t('actions.edit')}
          </GatedButton>
          <GatedButton
            size="sm"
            variant="outline"
            disabled={!canReassign || closed || acting}
            title={
              !canReassign
                ? t('gate.reassign')
                : closed
                  ? closedGate
                  : undefined
            }
            onClick={() => setOpen('reassign')}
          >
            <UserRoundCog className="size-4" aria-hidden />
            {t('actions.reassign')}
          </GatedButton>
          <GatedButton
            size="sm"
            variant="outline"
            disabled={docsBlocked}
            title={
              c.isLead
                ? noGroup
                : !canWrite
                  ? noWrite
                  : closed
                    ? closedGate
                    : undefined
            }
            onClick={() => setOpen('docs')}
          >
            <FileQuestion className="size-4" aria-hidden />
            {t('actions.docs')}
          </GatedButton>
          {canTakeOver(detail.role) && (
            <GatedButton
              size="sm"
              variant="outline"
              disabled={
                !TAKEOVER_TEMPLATE_APPROVED || closed || acting || c.isLead
              }
              title={
                c.isLead
                  ? noGroup
                  : !TAKEOVER_TEMPLATE_APPROVED
                    ? t('takeover.awaiting')
                    : closed
                      ? closedGate
                      : undefined
              }
              onClick={() => void takeOver()}
            >
              <Hand className="size-4" aria-hidden />
              {t('actions.takeover')}
            </GatedButton>
          )}
          {owedReason && (
            <Button
              size="sm"
              variant="outline"
              disabled={acting}
              onClick={() => setOpen('reason')}
            >
              <MessageSquareText className="size-4" aria-hidden />
              {t('actions.addReason')}
            </Button>
          )}
          {showSnooze &&
            (snoozed ? (
              <Button
                size="sm"
                variant="outline"
                disabled={acting}
                onClick={() => void unsnooze()}
              >
                <AlarmClockOff className="size-4" aria-hidden />
                {ts('unsnooze')}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={acting}
                onClick={() => setOpen('snooze')}
              >
                <AlarmClock className="size-4" aria-hidden />
                {ts('snooze')}
              </Button>
            ))}
          {canWrite && (
            <ApplyMacroMenu
              caseId={caseId}
              disabled={acting}
              onApplied={() => void reload()}
            />
          )}
          {/* Shown only while the workspace has the assistant on (or to
              those who switch it). */}
          <CaseAssistantButton
            caseId={caseId}
            onChanged={() => void reload()}
          />
        </div>
        {c.isLead && (
          <p className="text-muted-foreground -mt-1 text-xs">{noGroup}</p>
        )}
        {canTakeOver(detail.role) && !TAKEOVER_TEMPLATE_APPROVED && (
          <p className="text-muted-foreground -mt-1 text-xs">
            {t('takeover.awaiting')}
          </p>
        )}
      </header>

      <CaseRefreshContext.Provider value={detail}>
        <CaseActionsContext.Provider value={actions}>
          <Tabs
            value={activeTab}
            onValueChange={changeTab}
            className="min-h-0 flex-1"
          >
            <TabsList className="max-w-full justify-start overflow-x-auto">
              {visibleCaseTabs(canSeeAudit, brainOn).map((name) => (
                <TabsTrigger
                  key={name}
                  value={name}
                  className="flex-none"
                  disabled={caseTabDisabled(name, c.isLead)}
                  title={caseTabDisabled(name, c.isLead) ? noGroup : undefined}
                >
                  {t(`tabs.${name}`)}
                </TabsTrigger>
              ))}
            </TabsList>
            {visibleCaseTabs(canSeeAudit, brainOn).map((name) => {
              const Body = name === 'notes' ? null : TAB_BODY[name];
              return (
                <TabsContent key={name} value={name} className="min-h-0 flex-1">
                  {activeTab === name &&
                    (Body ? (
                      <Body {...tabProps} />
                    ) : (
                      <NotesTab key={caseId} {...tabProps} draft={noteDraft} />
                    ))}
                </TabsContent>
              );
            })}
          </Tabs>
        </CaseActionsContext.Provider>
      </CaseRefreshContext.Provider>

      {open === 'move' && (
        <MoveStageDialog
          open={open === 'move'}
          onOpenChange={(o) => !o && setOpen(null)}
          detail={detail}
          onChanged={() => void reload()}
        />
      )}
      {open === 'reason' && owedReason && (
        <MoveStageDialog
          open
          onOpenChange={(o) => !o && setOpen(null)}
          detail={detail}
          onChanged={() => void reload()}
          reasonFor={owedReason}
        />
      )}
      {open === 'edit' && (
        <EditDetailsDialog
          open={open === 'edit'}
          onOpenChange={(o) => !o && setOpen(null)}
          detail={detail}
          onChanged={() => void reload()}
        />
      )}
      {open === 'reassign' && (
        <ReassignDialog
          open={open === 'reassign'}
          onOpenChange={(o) => !o && setOpen(null)}
          detail={detail}
          onChanged={() => void reload()}
          members={members}
        />
      )}
      {open === 'snooze' && (
        <SnoozeDialog
          open={open === 'snooze'}
          onOpenChange={(o) => !o && setOpen(null)}
          caseId={caseId}
          onChanged={() => void reload()}
        />
      )}
      <ConfirmDialog
        open={open === 'docs'}
        onOpenChange={(o) => !o && setOpen(null)}
        title={t('docs.title')}
        description={t('docs.body')}
        cancelLabel={t('cancel')}
        confirmLabel={t('docs.confirm')}
        onConfirm={() => void requestDocs()}
      />
      <ConfirmDialog
        open={recentRequest !== null}
        onOpenChange={(o) => !o && setRecentRequest(null)}
        title={t('docs.recentTitle')}
        description={t('docs.recentBody', {
          name: person(recentRequest?.by ?? null),
          time: dateLabel(recentRequest?.at ?? null) ?? '',
        })}
        cancelLabel={t('cancel')}
        confirmLabel={t('docs.sendAgain')}
        onConfirm={() => void requestDocs(true)}
      />
    </div>
  );
}
