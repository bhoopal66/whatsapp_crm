'use client';

// ============================================================
// The sales activity log (migration 463) for one deal or one customer:
// the latest logged calls, meetings, WhatsApp exchanges and emails, and
// a short form to log one that already happened.
//
// Reads and writes go through the person's own row rules: an activity
// on a deal is seen by whoever sees the deal, one on a customer alone by
// whoever sees the customer. Agents and up log; the author or an admin
// deletes; no one edits.
//
// Mounted inside the deal form's <form>, so this is never a <form> of
// its own, every button is type="button", and Enter in the title does
// not submit the deal.
// ============================================================

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  CircleDot,
  Loader2,
  Mail,
  MessageCircle,
  Phone,
  Plus,
  Trash2,
  Users,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { FailedLine } from '@/components/contacts/customer/failed-line';
import { useAuth } from '@/hooks/use-auth';
import { usePbxNames } from '@/hooks/use-pbx-names';
import { hasMinRole } from '@/lib/auth/roles';
import {
  ACTIVITY_KINDS,
  ACTIVITY_SUMMARY_MAX,
  ACTIVITY_TITLE_MAX,
  canDeleteActivity,
  checkActivity,
  fromLocalInput,
  isActivityKind,
  toLocalInput,
  type ActivityKind,
} from '@/lib/pipelines/activities';
import { createClient } from '@/lib/supabase/client';

const DEVICE_ZONE =
  typeof Intl === 'undefined'
    ? undefined
    : Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The latest this many; an older one is in the API (list_activities). */
const SHOWN = 50;

const ICONS: Record<ActivityKind, typeof Phone> = {
  call: Phone,
  meeting: Users,
  whatsapp: MessageCircle,
  email: Mail,
  other: CircleDot,
};

type Activity = {
  id: string;
  kind: ActivityKind;
  occurred_at: string;
  title: string;
  summary: string | null;
  created_by: string | null;
};

type Draft = {
  kind: ActivityKind;
  when: string;
  title: string;
  summary: string;
};

const blank = (): Draft => ({
  kind: 'call',
  when: toLocalInput(new Date()),
  title: '',
  summary: '',
});

export function ActivityLog({
  dealId,
  contactId,
  frame,
}: {
  /** The deal's activities; with no deal, the customer's. */
  dealId?: string;
  contactId?: string;
  frame: (
    title: string,
    action: React.ReactNode,
    body: React.ReactNode
  ) => React.ReactNode;
}) {
  const t = useTranslations('Pipelines.activity');
  const format = useFormatter();
  const { accountId, user, profile } = useAuth();
  const names = usePbxNames();
  const supabase = useMemo(() => createClient(), []);
  const me = user?.id ?? null;
  const role = profile?.account_role ?? null;
  const canLog = !!role && hasMinRole(role, 'agent');
  const isAdmin = !!role && hasMinRole(role, 'admin');

  const [rows, setRows] = useState<Activity[] | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);

  useEffect(() => {
    if (!dealId && !contactId) return;
    let live = true;
    let q = supabase
      .from('sales_activities')
      .select('id, kind, occurred_at, title, summary, created_by');
    q = dealId ? q.eq('deal_id', dealId) : q.eq('contact_id', contactId!);
    void q
      .order('occurred_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(SHOWN)
      .then(({ data, error }) => {
        if (!live) return;
        if (error) setRows('failed');
        else
          setRows(
            ((data ?? []) as Activity[]).filter((a) => isActivityKind(a.kind))
          );
      });
    return () => {
      live = false;
    };
  }, [supabase, dealId, contactId, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const save = async () => {
    // Enter in the title also lands here: never a second insert while
    // the first is on its way.
    if (!draft || !accountId || saving) return;
    const at = fromLocalInput(draft.when);
    const checked = checkActivity({
      kind: draft.kind,
      title: draft.title,
      summary: draft.summary,
      occurredAt: at ?? '',
    });
    if (!checked.ok) {
      toast.error(t(`problems.${checked.problem}`));
      return;
    }
    setSaving(true);
    const { error } = await supabase.from('sales_activities').insert({
      account_id: accountId,
      deal_id: dealId ?? null,
      contact_id: dealId ? null : (contactId ?? null),
      ...checked.draft,
    });
    setSaving(false);
    if (error) {
      toast.error(t('saveFailed'));
      return;
    }
    toast.success(t('logged'));
    setDraft(null);
    reload();
  };

  const remove = async (id: string) => {
    setDeleting(id);
    const { data, error } = await supabase
      .from('sales_activities')
      .delete()
      .eq('id', id)
      .select('id');
    setDeleting(null);
    if (error || !data || data.length === 0) {
      toast.error(t('deleteFailed'));
      return;
    }
    toast.success(t('deleted'));
    reload();
  };

  const who = (by: string | null) =>
    by === null
      ? t('byApi')
      : by === me
        ? t('byYou')
        : (names[by] ?? t('colleague'));

  const action =
    canLog && !draft ? (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => setDraft(blank())}
      >
        <Plus className="me-1 h-3.5 w-3.5" />
        {t('log')}
      </Button>
    ) : null;

  const idBase = `activity-${dealId ?? contactId}`;
  const body = (
    <div className="space-y-3">
      {draft && (
        <div className="border-border bg-card-2 grid gap-2 rounded-md border p-3">
          <div className="grid grid-cols-2 gap-2">
            <div className="grid gap-1">
              <Label
                htmlFor={`${idBase}-kind`}
                className="text-muted-foreground text-xs"
              >
                {t('kind')}
              </Label>
              <select
                id={`${idBase}-kind`}
                value={draft.kind}
                onChange={(e) =>
                  isActivityKind(e.target.value) &&
                  setDraft({ ...draft, kind: e.target.value })
                }
                className="border-input bg-card dark:bg-input/30 text-foreground focus:border-primary h-9 w-full rounded-lg border px-2.5 text-sm outline-none"
              >
                {ACTIVITY_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(`kinds.${k}`)}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid gap-1">
              <Label
                htmlFor={`${idBase}-when`}
                className="text-muted-foreground text-xs"
              >
                {t('when')}
              </Label>
              <Input
                id={`${idBase}-when`}
                type="datetime-local"
                value={draft.when}
                max={toLocalInput(new Date())}
                onChange={(e) => setDraft({ ...draft, when: e.target.value })}
              />
            </div>
          </div>
          <div className="grid gap-1">
            <Label
              htmlFor={`${idBase}-title`}
              className="text-muted-foreground text-xs"
            >
              {t('titleLabel')}
            </Label>
            <Input
              id={`${idBase}-title`}
              value={draft.title}
              maxLength={ACTIVITY_TITLE_MAX}
              placeholder={t('titlePlaceholder')}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void save();
                }
              }}
            />
          </div>
          <div className="grid gap-1">
            <Label
              htmlFor={`${idBase}-summary`}
              className="text-muted-foreground text-xs"
            >
              {t('summary')}
            </Label>
            <Textarea
              id={`${idBase}-summary`}
              value={draft.summary}
              maxLength={ACTIVITY_SUMMARY_MAX}
              placeholder={t('summaryPlaceholder')}
              onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
              className="min-h-[72px]"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => setDraft(null)}
            >
              {t('cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || !draft.title.trim()}
              onClick={() => void save()}
            >
              {saving && <Loader2 className="me-1 h-3.5 w-3.5 animate-spin" />}
              {t('save')}
            </Button>
          </div>
        </div>
      )}

      {rows === null ? (
        <div className="bg-muted h-10 animate-pulse rounded" aria-hidden />
      ) : rows === 'failed' ? (
        <FailedLine
          onRetry={() => {
            setRows(null);
            reload();
          }}
        />
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('empty')}</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((a) => {
            const Icon = ICONS[a.kind];
            return (
              <li
                key={a.id}
                className="border-border bg-card-2 rounded-lg border p-2.5 text-sm"
              >
                <div className="flex items-start gap-2">
                  <Icon
                    className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0"
                    aria-label={t(`kinds.${a.kind}`)}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium break-words">{a.title}</p>
                    <p className="text-muted-foreground text-xs">
                      {t(`kinds.${a.kind}`)} ·{' '}
                      {format.dateTime(new Date(a.occurred_at), {
                        dateStyle: 'medium',
                        timeStyle: 'short',
                        // The device's zone, the one the form takes
                        // the time in: what was entered reads back.
                        timeZone: DEVICE_ZONE,
                      })}{' '}
                      · {who(a.created_by)}
                    </p>
                    {a.summary && (
                      <p className="mt-1 break-words whitespace-pre-line">
                        {a.summary}
                      </p>
                    )}
                  </div>
                  {canDeleteActivity(a.created_by, me, isAdmin) && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('delete')}
                      disabled={deleting === a.id}
                      onClick={() => void remove(a.id)}
                    >
                      {deleting === a.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
          {rows.length === SHOWN && (
            <li className="text-muted-foreground text-xs">
              {t('latestOnly', { count: SHOWN })}
            </li>
          )}
        </ul>
      )}
    </div>
  );

  return <>{frame(t('title'), action, body)}</>;
}
