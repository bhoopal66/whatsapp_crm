'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  Copy,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';

import { useAuth } from '@/hooks/use-auth';
import { ErrorState } from '@/components/dashboard/error-state';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useWorkspaceTeams } from '@/components/meetings/use-workspace-teams';
import type { Department } from '@/lib/auth/departments';
import { createClient } from '@/lib/supabase/client';
import { teamPeople } from '@/lib/teams/team-invitees';
import {
  deleteStaffAlert,
  getAutomationNumber,
  listStaffAlerts,
  setStaffAlertEnabled,
  staffAlertLog,
  testStaffAlert,
} from '@/lib/staff-alerts/client';
import type {
  AutomationNumberResponse,
  StaffAlertLogResponse,
  StaffAlertRule,
  StaffAlertRuleInput,
  StaffAlertsListResponse,
  StaffAlertSendStatus,
} from '@/lib/staff-alerts/types';
import {
  activeStaffMembers,
  automationNumberName,
  automationNumberSending,
  companyNumberOptions,
  daysSummary,
  duplicateInput,
  errorMessageKey,
  lastRunSummary,
  newDraft,
  numberCoverage,
  ruleToInput,
  ruleWarnings,
  safeTimeZone,
  sendReason,
  sortSendsNewestFirst,
  weekdayLabel,
  whoSummary,
  zonedTime,
  type ChannelLike,
} from '@/lib/staff-alerts/view';
import { AutomationNumberCard } from './automation-number-card';
import {
  StaffAlertEditor,
  type StaffAlertEditorContext,
  type StaffAlertEditorMember,
  type StaffAlertEditorTemplate,
} from './staff-alert-editor';
import { StaffAlertPreviewDialog } from './staff-alert-preview-dialog';
import { ReturnedCard } from './returned-card';
import { SettingsPanelHead } from './settings-panel-head';
import { ToSubmitCard } from './to-submit-card';
import { MorningBriefAgentCard } from './morning-brief-agent-card';
import { MorningBriefCard } from './morning-brief-card';
import { UnfundedCard } from './unfunded-card';

type MemberRow = StaffAlertEditorMember & { full_name: string | null };

interface Loaded {
  list: StaffAlertsListResponse;
  members: StaffAlertEditorMember[];
  channels: ChannelLike[];
  templates: StaffAlertEditorTemplate[];
  /** Null when only this could not be read: its card says so. */
  number: AutomationNumberResponse | null;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Loads everything the panel and the editor need; throws on any miss but
 * the number for automatic messages.
 */
async function loadAll(accountId: string): Promise<Loaded> {
  const [list, members, channels, templates, number] = await Promise.all([
    listStaffAlerts(),
    fetchJson<{ members: MemberRow[] }>('/api/account/members'),
    fetchJson<{ channels: ChannelLike[] }>('/api/whatsapp/channels'),
    createClient()
      .from('message_templates')
      .select(
        'id, name, language, category, status, body_text, header_type, header_content, header_media_url, buttons'
      )
      .eq('account_id', accountId)
      .order('name'),
    getAutomationNumber(),
  ]);
  if (!list.ok) throw new Error(list.error);
  if (templates.error) throw new Error(templates.error.message);
  return {
    list: list.data,
    members: (members.members ?? []).map((m) => ({
      ...m,
      full_name: m.full_name ?? '',
    })),
    channels: channels.channels ?? [],
    templates: (templates.data ?? []) as StaffAlertEditorTemplate[],
    number: number.ok ? number.data : null,
  };
}

const STATUS_CLASS: Record<StaffAlertSendStatus, string> = {
  sent: 'bg-success-soft text-success',
  failed: 'bg-destructive-soft text-destructive',
  skipped: 'bg-muted text-muted-foreground',
  queued: 'bg-info-soft text-info',
  sending: 'bg-info-soft text-info',
};

/**
 * Settings -> AI & automation -> Staff alerts (migration 415): rules
 * that send a WhatsApp message to staff's personal numbers when a
 * condition holds at a check time, and the log of what went out.
 * Owner/admin only (the section's gate, the routes and RLS).
 */
export function StaffAlertsPanel() {
  const t = useTranslations('StaffAlerts');
  const tRoles = useTranslations('Settings.roles');
  const tDepts = useTranslations('Settings.departments.names');
  const locale = useLocale();
  const { accountId, user } = useAuth();
  const workspaceTeams = useWorkspaceTeams();

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const loadedRef = useRef(false);
  /** Moves on with each change of the number: an older read is dropped. */
  const numberSeq = useRef(0);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [logNonce, setLogNonce] = useState(0);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<{
    ruleId: string | null;
    initial: StaffAlertRuleInput;
  }>(() => ({ ruleId: null, initial: newDraft('', '') }));
  const [previewInput, setPreviewInput] = useState<StaffAlertRuleInput | null>(
    null
  );
  const [deleting, setDeleting] = useState<StaffAlertRule | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [toggling, setToggling] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    const seq = numberSeq.current;
    (async () => {
      try {
        const next = await loadAll(accountId);
        if (cancelled) return;
        const number = seq === numberSeq.current ? next.number : null;
        setLoaded((prev) => ({
          ...next,
          number: number ?? prev?.number ?? null,
        }));
        setFailed(false);
      } catch {
        if (cancelled) return;
        // A reload after a save keeps the page it has; only a first
        // load that never produced data shows the full error state.
        if (loadedRef.current) toast.error(t('reloadFailed'));
        else setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId, attempt, t]);

  useEffect(() => {
    loadedRef.current = loaded !== null;
  }, [loaded]);

  const reload = useCallback(() => {
    setAttempt((n) => n + 1);
    setLogNonce((n) => n + 1);
  }, []);

  const setNumber = (number: AutomationNumberResponse) => {
    numberSeq.current += 1;
    setLoaded((prev) => (prev ? { ...prev, number } : prev));
  };
  const reloadNumber = async () => {
    const seq = ++numberSeq.current;
    const res = await getAutomationNumber();
    if (seq !== numberSeq.current) return;
    if (res.ok) setNumber(res.data);
    else toast.error(t('automationNumber.loadFailed'));
  };
  const automation = loaded?.number?.number ?? null;
  const automationName = automationNumberName(automation);

  const timezone = safeTimeZone(loaded?.list.timezone);
  const activeMembers = useMemo(
    () => activeStaffMembers(loaded?.members ?? []),
    [loaded]
  );
  const context = useMemo<StaffAlertEditorContext>(() => {
    const mine = activeMembers.find((m) => m.user_id === user?.id);
    return {
      members: activeMembers,
      teams: workspaceTeams.map((team) => ({
        id: team.id,
        name: team.name,
        member_ids: teamPeople(team),
      })),
      channels: loaded?.channels ?? [],
      automationNumber: automationName,
      templates: loaded?.templates ?? [],
      timezone,
      me: {
        user_id: user?.id ?? '',
        full_name: mine?.full_name ?? '',
        has_number: !!mine?.whatsapp_number?.trim(),
      },
    };
  }, [
    activeMembers,
    workspaceTeams,
    loaded,
    automationName,
    timezone,
    user?.id,
  ]);
  const numberOptions = useMemo(
    () => companyNumberOptions(loaded?.channels ?? []),
    [loaded]
  );

  const errorSentence = (raw: string) => {
    const { key, detail } = errorMessageKey(raw);
    const text = t(`errors.${key}` as 'errors.unknown');
    return detail ? `${text} (${detail})` : text;
  };

  const head = (action?: ReactNode) => (
    <SettingsPanelHead
      title={t('title')}
      description={t('description')}
      action={action}
    />
  );

  if (failed && !loaded) {
    return (
      <div>
        {head()}
        <ErrorState
          message={t('loadFailed')}
          onRetry={() => {
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        />
      </div>
    );
  }
  if (!loaded) {
    return (
      <div>
        {head()}
        <Loader2 className="text-muted-foreground size-4 animate-spin" />
      </div>
    );
  }

  const { rules, runs } = loaded.list;
  const coverage = numberCoverage(loaded.members);
  const now = new Date();

  const openNew = () => {
    setEditing({ ruleId: null, initial: newDraft('', '') });
    setEditorOpen(true);
  };
  const openEdit = (rule: StaffAlertRule) => {
    setEditing({ ruleId: rule.id, initial: ruleToInput(rule) });
    setEditorOpen(true);
  };
  const openDuplicate = (rule: StaffAlertRule) => {
    setEditing({
      ruleId: null,
      initial: duplicateInput(rule, (name) => t('copyName', { name })),
    });
    setEditorOpen(true);
  };

  const setRules = (fn: (r: StaffAlertRule[]) => StaffAlertRule[]) =>
    setLoaded((prev) =>
      prev
        ? { ...prev, list: { ...prev.list, rules: fn(prev.list.rules) } }
        : prev
    );

  const toggle = async (rule: StaffAlertRule, enabled: boolean) => {
    if (toggling.has(rule.id)) return;
    setToggling((s) => new Set(s).add(rule.id));
    setRules((rs) => rs.map((r) => (r.id === rule.id ? { ...r, enabled } : r)));
    const res = await setStaffAlertEnabled(rule.id, enabled);
    if (res.ok) {
      setRules((rs) => rs.map((r) => (r.id === rule.id ? res.data.rule : r)));
    } else {
      setRules((rs) =>
        rs.map((r) => (r.id === rule.id ? { ...r, enabled: rule.enabled } : r))
      );
      toast.error(t('toggleFailed'), { description: errorSentence(res.error) });
    }
    setToggling((s) => {
      const next = new Set(s);
      next.delete(rule.id);
      return next;
    });
  };

  const sendTest = async (rule: StaffAlertRule) => {
    setTesting(rule.id);
    const res = await testStaffAlert(ruleToInput(rule), rule.id);
    setTesting(null);
    if (res.ok) {
      toast.success(
        res.data.sent_from
          ? t(automationName ? 'testSentFromNumber' : 'testSentFrom', {
              number: res.data.sent_from,
            })
          : t('testSent'),
        { description: res.data.text }
      );
      setLogNonce((n) => n + 1);
    } else {
      toast.error(t('testFailed'), { description: errorSentence(res.error) });
    }
  };

  const confirmDelete = async () => {
    const rule = deleting;
    if (!rule) return;
    const res = await deleteStaffAlert(rule.id);
    setDeleting(null);
    if (res.ok) {
      toast.success(t('deleted', { name: rule.name }));
      reload();
    } else {
      toast.error(t('deleteFailed'), {
        description: errorSentence(res.error),
      });
    }
  };

  const daysText = (rule: StaffAlertRule) => {
    const d = daysSummary(rule.days);
    if (d.key !== 'list') return t(`days.${d.key}`);
    return d.days.map((day) => weekdayLabel(day, locale)).join(', ');
  };
  const conditionText = (rule: StaffAlertRule) => {
    if (rule.kind === 'crm') return t('condition.crm');
    if (rule.kind === 'messages') {
      return t('condition.messages', {
        n: rule.min_count,
        since: rule.count_from,
      });
    }
    return t('condition.calls', { n: rule.min_count, since: rule.count_from });
  };
  const whoText = (rule: StaffAlertRule) => {
    const w = whoSummary(rule);
    const parts: string[] = [];
    if (w.everyone) parts.push(t('who.everyone'));
    if (w.roles.length) parts.push(w.roles.map((r) => tRoles(r)).join(', '));
    if (w.teams) parts.push(t('who.teams', { n: w.teams }));
    if (w.departments.length) {
      parts.push(w.departments.map((d: Department) => tDepts(d)).join(', '));
    }
    if (w.people) parts.push(t('who.people', { n: w.people }));
    if (w.excluded) parts.push(t('who.excluded', { n: w.excluded }));
    if (w.extensionOnly) parts.push(t('who.extension'));
    if (w.seenTodayOnly) parts.push(t('who.seenToday'));
    return parts.join(' · ');
  };
  const lastRunText = (rule: StaffAlertRule) => {
    const run = runs.find((r) => r.rule_id === rule.id);
    const s = lastRunSummary(run, now, timezone);
    if (s.key === 'never') return t('lastRun.never');
    const count = t('lastRun.messages', { n: s.count });
    if (s.key === 'today') {
      return (
        <>
          {t('lastRun.today')} <span dir="ltr">{s.time}</span> · {count}
        </>
      );
    }
    const date = new Intl.DateTimeFormat(locale, {
      timeZone: timezone,
      day: 'numeric',
      month: 'short',
    }).format(new Date(s.at));
    return (
      <>
        {t('lastRun.onDate', { date })} <span dir="ltr">{s.time}</span> ·{' '}
        {count}
      </>
    );
  };

  const newButton = (
    <Button size="sm" onClick={openNew}>
      <Plus />
      {t('newRule')}
    </Button>
  );

  return (
    <div className="space-y-6">
      {head(newButton)}

      <div className="text-muted-foreground -mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <span>{t('timesIn', { zone: timezone })}</span>
        <span>
          {t('coverage', { n: coverage.withNumber, total: coverage.total })}
        </span>
      </div>

      {coverage.withNumber === 0 ? (
        <div className="border-warning/40 bg-warning-soft text-foreground rounded-md border px-3 py-2 text-sm">
          {t('noNumbersYet')}
        </div>
      ) : null}

      <AutomationNumberCard
        info={loaded.number}
        onChange={setNumber}
        onReload={reloadNumber}
      />

      <ToSubmitCard
        members={activeMembers}
        automation={automation}
        onSent={() => setLogNonce((n) => n + 1)}
      />

      <ReturnedCard />

      <UnfundedCard templates={loaded.templates} timezone={timezone} />

      <MorningBriefCard />

      <MorningBriefAgentCard />

      {rules.length === 0 ? (
        <div className="bg-card flex flex-col items-center gap-3 rounded-lg border px-4 py-10 text-center">
          <p className="text-foreground text-sm font-medium">
            {t('empty.title')}
          </p>
          <p className="text-muted-foreground max-w-[50ch] text-sm">
            {t('empty.body')}
          </p>
          {newButton}
        </div>
      ) : (
        <ul className="space-y-3">
          {rules.map((rule) => {
            const from =
              automationNumberSending(automation) ??
              numberOptions.find((o) => o.id === rule.channel_id)?.label;
            const warnings = ruleWarnings(
              rule,
              numberOptions,
              loaded.templates,
              automation
            );
            return (
              <li
                key={rule.id}
                className="bg-card flex items-start gap-3 rounded-lg border p-4"
              >
                <Switch
                  checked={rule.enabled}
                  disabled={toggling.has(rule.id)}
                  onCheckedChange={(v) => void toggle(rule, v)}
                  aria-label={t('enableRule', { name: rule.name })}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-foreground truncate text-sm font-medium">
                    {rule.name}
                  </p>
                  <p className="text-muted-foreground text-sm">
                    {t('summary', {
                      days: daysText(rule),
                      time: rule.check_time,
                      condition: conditionText(rule),
                    })}
                  </p>
                  <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
                    <Users className="size-3.5 shrink-0" aria-hidden />
                    <span className="min-w-0">{whoText(rule)}</span>
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {from ? <>{t('from', { number: from })} · </> : null}
                    {lastRunText(rule)}
                  </p>
                  {warnings.length ? (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {warnings.map((w) => (
                        <Badge
                          key={w}
                          className="bg-warning-soft text-warning h-auto shrink whitespace-normal"
                        >
                          {t(`warnings.${w}`)}
                        </Badge>
                      ))}
                    </div>
                  ) : null}
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t('actionsFor', { name: rule.name })}
                      />
                    }
                  >
                    {testing === rule.id ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <MoreHorizontal className="size-4" />
                    )}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-52">
                    <DropdownMenuItem onClick={() => openEdit(rule)}>
                      <Pencil />
                      {t('menu.edit')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => openDuplicate(rule)}>
                      <Copy />
                      {t('menu.duplicate')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => setPreviewInput(ruleToInput(rule))}
                    >
                      <Users />
                      {t('menu.preview')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={!context.me.has_number || testing !== null}
                      onClick={() => void sendTest(rule)}
                    >
                      <Send />
                      <span className="flex flex-col">
                        {t('menu.test')}
                        {!context.me.has_number ? (
                          <span className="text-muted-foreground text-xs">
                            {t('menu.testNeedsNumber')}
                          </span>
                        ) : null}
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => setDeleting(rule)}
                    >
                      <Trash2 />
                      {t('menu.delete')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            );
          })}
        </ul>
      )}

      <StaffAlertLogSection
        rules={rules}
        timezone={timezone}
        nonce={logNonce}
        onRefresh={() => setLogNonce((n) => n + 1)}
      />

      <StaffAlertEditor
        open={editorOpen}
        onOpenChange={setEditorOpen}
        ruleId={editing.ruleId}
        initial={editing.initial}
        context={context}
        onSaved={() => reload()}
      />
      <StaffAlertPreviewDialog
        open={previewInput !== null}
        onOpenChange={(o) => {
          if (!o) setPreviewInput(null);
        }}
        input={previewInput}
        timezone={timezone}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => {
          if (!o) setDeleting(null);
        }}
        title={t('deleteTitle', { name: deleting?.name ?? '' })}
        description={t('deleteBody')}
        cancelLabel={t('cancel')}
        confirmLabel={t('menu.delete')}
        onConfirm={() => void confirmDelete()}
        destructive
      />
    </div>
  );
}

const ALL_RULES = '__all__';

type LogResult =
  | { key: string; ok: true; data: StaffAlertLogResponse }
  | { key: string; ok: false; error: string };

function StaffAlertLogSection({
  rules,
  timezone,
  nonce,
  onRefresh,
}: {
  rules: StaffAlertRule[];
  timezone: string;
  nonce: number;
  onRefresh: () => void;
}) {
  const t = useTranslations('StaffAlerts');
  const locale = useLocale();
  const [ruleFilter, setRuleFilter] = useState(ALL_RULES);
  const [result, setResult] = useState<LogResult | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // A filter on a rule that has since been deleted shows all rules.
  const filterGone =
    ruleFilter !== ALL_RULES && !rules.some((r) => r.id === ruleFilter);
  const activeFilter = filterGone ? ALL_RULES : ruleFilter;
  const requestKey = `${activeFilter}|${nonce}`;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const ruleId = requestKey.split('|')[0];
      const res = await staffAlertLog({
        ruleId: ruleId === ALL_RULES ? null : ruleId,
        limit: 100,
      });
      if (cancelled) return;
      setResult(
        res.ok
          ? { key: requestKey, ok: true, data: res.data }
          : { key: requestKey, ok: false, error: res.error }
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [requestKey]);

  const current = result && result.key === requestKey ? result : null;
  const sends = useMemo(
    () => (current?.ok ? sortSendsNewestFirst(current.data.sends) : []),
    [current]
  );
  const filterItems = useMemo(
    () => ({
      [ALL_RULES]: t('log.allRules'),
      ...Object.fromEntries(rules.map((r) => [r.id, r.name])),
    }),
    [rules, t]
  );
  const dateFmt = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        timeZone: timezone,
        day: 'numeric',
        month: 'short',
      }),
    [locale, timezone]
  );

  const toggleRow = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  let body: ReactNode;
  if (!current) {
    body = <Loader2 className="text-muted-foreground size-4 animate-spin" />;
  } else if (!current.ok) {
    body = <ErrorState message={t('log.loadFailed')} onRetry={onRefresh} />;
  } else if (sends.length === 0) {
    body = <p className="text-muted-foreground text-sm">{t('log.empty')}</p>;
  } else {
    body = (
      <div className="bg-card rounded-lg border">
        <Table className="min-w-[44rem]">
          <TableHeader>
            <TableRow>
              <TableHead>{t('log.when')}</TableHead>
              <TableHead>{t('log.rule')}</TableHead>
              <TableHead>{t('log.person')}</TableHead>
              <TableHead>{t('log.status')}</TableHead>
              <TableHead>{t('log.message')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sends.map((s) => {
              const at = new Date(s.created_at);
              const reason = sendReason(s);
              const open = expanded.has(s.id);
              return (
                <Fragment key={s.id}>
                  <TableRow>
                    <TableCell className="text-muted-foreground align-top whitespace-nowrap">
                      {dateFmt.format(at)}{' '}
                      <span dir="ltr">{zonedTime(at, timezone)}</span>
                    </TableCell>
                    <TableCell className="max-w-48 truncate align-top">
                      {s.rule_name}
                    </TableCell>
                    <TableCell className="max-w-40 truncate align-top">
                      {s.full_name ?? t('log.unknownPerson')}
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge className={STATUS_CLASS[s.status]}>
                          {t(`status.${s.status}`)}
                        </Badge>
                        {s.is_test ? (
                          <Badge variant="outline">{t('log.test')}</Badge>
                        ) : null}
                      </div>
                      {reason ? (
                        <div className="mt-1 max-w-64 text-xs">
                          <p className="text-foreground">
                            {t(`errors.${reason.key}` as 'errors.unknown')}
                          </p>
                          {reason.detail ? (
                            <p className="text-muted-foreground break-words">
                              {reason.detail}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="align-top">
                      {s.message_text ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-expanded={open}
                          onClick={() => toggleRow(s.id)}
                        >
                          {open ? t('log.hideText') : t('log.showText')}
                        </Button>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                  {open && s.message_text ? (
                    <TableRow>
                      <TableCell colSpan={5} className="whitespace-normal">
                        <p className="bg-card-2 text-foreground rounded-md px-3 py-2 text-sm whitespace-pre-wrap">
                          {s.message_text}
                        </p>
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </div>
    );
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-foreground text-sm font-semibold">
          {t('log.title')}
        </h3>
        <div className="flex items-center gap-2">
          <Select
            items={filterItems}
            value={activeFilter}
            onValueChange={(v) => setRuleFilter(v ?? ALL_RULES)}
          >
            <SelectTrigger aria-label={t('log.filterLabel')} className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(filterItems).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw />
            {t('log.refresh')}
          </Button>
        </div>
      </div>
      {body}
    </section>
  );
}
