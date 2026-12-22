'use client';

// ============================================================
// Settings → WhatsApp → Sending rules: which number each kind of message
// goes out from.
//
// A reply is not a rule: it goes from the number the customer wrote to,
// and the page says so first, because that is what people look for here.
// The rest falls back on the default number, or on the linked phones in
// turn (466). AI replies are shown, and chosen in AI Agents: the save sends only what was changed here, so
// neither screen can overwrite the other's.
// ============================================================

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  Info,
  Loader2,
  Reply,
  ShieldCheck,
  Star,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useFailureWords } from '@/hooks/use-failure-words';

import { ErrorState } from '@/components/dashboard/error-state';
import { EmptyState } from '@/components/dashboard/empty-state';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  channelDisplayName,
  isLinkedDeviceNumber,
} from '@/lib/whatsapp/channel-management';
import {
  JOBS,
  splitNumbers,
  takesOver,
  usualNumber,
  type Job,
  type JobRow,
  type NumberRow,
} from '@/lib/whatsapp/number-overview';
import { openToAll } from '@/lib/whatsapp/spread';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

import { isPlainClick, settingsHref } from '../settings-nav';
import { SettingsPanelHead } from '../settings-panel-head';
import type { SettingsSection } from '../settings-sections';
import { Fold, JOB_ICONS, Panel } from './parts';
import { SendProtection } from './send-protection';
import { invalidateNumberCaches } from './use-number-hub';

/** The picker's value for "no number of its own". */
const DEFAULT = '__default__';

/** The default picker's value for the linked phones in turn. */
const SHARED = '__shared__';

/** The AI's number is chosen in AI Agents → Auto-reply → "Reply on". */
const CHOSEN_HERE = JOBS.filter((job) => job !== 'ai_reply');

/** Jobs that write by themselves, into chats that are already going on. */
const BY_ITSELF: readonly Job[] = ['automation', 'flow'];

export function SendingRules({
  onOpenAi,
  onOpenSection,
}: {
  onOpenAi: () => void;
  onOpenSection: (section: SettingsSection) => void;
}) {
  const t = useTranslations('Settings.waRules');
  const tProtection = useTranslations('Settings.sendProtection');
  const failureWords = useFailureWords();

  const [numbers, setNumbers] = useState<NumberRow[] | null>(null);
  const [rules, setRules] = useState<JobRow[]>([]);
  // The phones that share the default work; null: one number does it.
  const [shared, setShared] = useState<string[] | null>(null);
  const [aiEverywhere, setAiEverywhere] = useState(false);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  // Only what was changed, so a save sends nothing else. Null: the default.
  const [changed, setChanged] = useState<Partial<Record<Job, string | null>>>(
    {}
  );
  // A number's id, or SHARED.
  const [newDefault, setNewDefault] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const [rulesRes, numbersRes] = await Promise.all([
        fetch('/api/whatsapp/routes', { cache: 'no-store' }),
        fetch('/api/whatsapp/channels', { cache: 'no-store' }),
      ]);
      if (!rulesRes.ok || !numbersRes.ok) throw new Error('load failed');
      const rulesBody = await rulesRes.json();
      const numbersBody = await numbersRes.json();
      setRules(rulesBody.routes ?? []);
      setShared(rulesBody.shared ?? null);
      setAiEverywhere(!!rulesBody.ai_numbers);
      setNumbers(splitNumbers(numbersBody.channels ?? []).company);
      setChanged({});
      setNewDefault(null);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = newDefault !== null || Object.keys(changed).length > 0;

  async function save() {
    setSaving(true);
    try {
      const res = await fetch('/api/whatsapp/routes', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          routes: changed,
          ...(newDefault === SHARED
            ? { share_new_chats: true }
            : newDefault
              ? { share_new_chats: false, primary_config_id: newDefault }
              : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) toast.success(t('saved'));
      else toast.error(body?.error || t('saveFailed'));
      // `saved`: only a part went through. The page shows what holds now.
      if (res.ok || body?.saved) {
        invalidateNumberCaches();
        await load();
      }
    } catch (err) {
      toast.error(failureWords(err, t('saveFailed')));
    } finally {
      setSaving(false);
    }
  }

  const head = (
    <SettingsPanelHead title={t('title')} description={t('description')} />
  );

  if (failed) {
    return (
      <div>
        {head}
        <ErrorState message={t('loadFailed')} onRetry={() => void load()} />
      </div>
    );
  }
  if (numbers === null) {
    return (
      <div>
        {head}
        <div className="space-y-4" aria-busy="true">
          <div className="bg-muted/60 h-20 animate-pulse rounded-xl" />
          <div className="bg-muted/60 h-80 animate-pulse rounded-xl" />
        </div>
      </div>
    );
  }

  const usual =
    numbers.find((n) => n.id === newDefault) ?? usualNumber(numbers, rules);
  if (!usual) {
    return (
      <div>
        {head}
        <EmptyState title={t('none')} hint={t('noneHint')} icon={Info}>
          <SectionLink section="whatsapp" onOpen={onOpenSection}>
            {t('toNumbers')}
          </SectionLink>
        </EmptyState>
      </div>
    );
  }

  const phones = numbers.filter((n) => isLinkedDeviceNumber(n.provider));
  const sharing = newDefault ? newDefault === SHARED : shared !== null;
  /** Those that take part: in all of it, or for the people limited to them. */
  const takingPart = (forAll: boolean) =>
    numbers
      .filter(
        (n) =>
          shared?.includes(n.id) && openToAll(numbers).includes(n) === forAll
      )
      .map(channelDisplayName)
      .join(', ');

  /** What was chosen for a job: a number's id, or the default. */
  const choice = (job: Job): string =>
    (job in changed
      ? changed[job]
      : rules.find((r) => r.surface === job)?.config_id) ?? DEFAULT;
  const numberOf = (job: Job): NumberRow =>
    numbers.find((n) => n.id === choice(job)) ?? usual;
  const optionName = (n: NumberRow) =>
    isNumberDown(n)
      ? t('optionDown', { name: channelDisplayName(n) })
      : channelDisplayName(n);

  return (
    <div className="animate-in fade-in-50 space-y-4 duration-200">
      {head}

      <Panel className="flex items-start gap-3 px-4 py-3.5">
        <Reply
          aria-hidden
          className="text-success mt-0.5 size-5 shrink-0 rtl:-scale-x-100"
        />
        <div>
          <p className="text-foreground text-sm font-semibold">
            {t('replies.title')}
          </p>
          <p className="text-muted-foreground mt-0.5 text-sm">
            {t('replies.body')}
          </p>
        </div>
      </Panel>

      {numbers.length === 1 ? (
        <Panel className="flex flex-wrap items-center gap-3 px-4 py-3.5">
          <Star aria-hidden className="text-primary size-5 shrink-0" />
          <div className="min-w-0 flex-1 basis-64">
            <p className="text-foreground text-sm font-semibold">
              {t('onlyOne.title', { name: channelDisplayName(usual) })}
            </p>
            <p className="text-muted-foreground mt-0.5 text-sm">
              {t('onlyOne.body')}
            </p>
          </div>
          <SectionLink section="whatsapp" onOpen={onOpenSection}>
            {t('toNumbers')}
          </SectionLink>
        </Panel>
      ) : (
        <Panel>
          <Rule
            icon={Star}
            title={t('default.title')}
            body={[
              t(sharing ? 'shared.body' : 'default.body'),
              ...(sharing
                ? ([
                    ['shared.names', takingPart(true)],
                    ['shared.limited', takingPart(false)],
                  ] as const)
                : []
              ).map(([line, names]) => names && t(line, { names })),
            ]
              .filter(Boolean)
              .join(' ')}
            // Shared, a phone that is down is left out: nothing waits.
            chosen={sharing ? null : usual}
            numbers={numbers}
          >
            <NumberPicker
              label={t('default.title')}
              value={sharing ? SHARED : usual.id}
              disabled={saving}
              text={sharing ? t('shared.option') : optionName(usual)}
              options={[
                ...(phones.length > 1
                  ? [{ id: SHARED, name: t('shared.option') }]
                  : []),
                ...numbers.map((n) => ({ id: n.id, name: optionName(n) })),
              ]}
              onChange={(id) => {
                const stored = shared
                  ? SHARED
                  : numbers.find((n) => n.is_primary)?.id;
                setNewDefault(id === stored ? null : id);
              }}
            />
          </Rule>
          {CHOSEN_HERE.map((job) => {
            const value = choice(job);
            const chosen = numberOf(job);
            const inherit = sharing
              ? t('useShared')
              : t('useDefault', { name: channelDisplayName(usual) });
            return (
              <Rule
                key={job}
                job={job}
                icon={JOB_ICONS[job]}
                title={t(`jobs.${job}.title`)}
                body={[
                  t(
                    job === 'inbox' && sharing
                      ? 'jobs.inbox.shared'
                      : `jobs.${job}.body`
                  ),
                  BY_ITSELF.includes(job) &&
                  isLinkedDeviceNumber(chosen.provider)
                    ? t('staysOnPhone')
                    : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                // The default number's own line already says it is down.
                chosen={value === DEFAULT ? null : chosen}
                numbers={numbers}
              >
                <NumberPicker
                  label={t(`jobs.${job}.title`)}
                  value={value}
                  disabled={saving}
                  text={value === DEFAULT ? inherit : optionName(chosen)}
                  options={[
                    { id: DEFAULT, name: inherit },
                    ...numbers.map((n) => ({ id: n.id, name: optionName(n) })),
                  ]}
                  onChange={(id) =>
                    setChanged((prev) => {
                      const next = { ...prev };
                      const stored =
                        rules.find((r) => r.surface === job)?.config_id ??
                        DEFAULT;
                      if (id === stored) delete next[job];
                      else next[job] = id === DEFAULT ? null : id;
                      return next;
                    })
                  }
                />
              </Rule>
            );
          })}
          <Rule
            job="ai_reply"
            icon={JOB_ICONS.ai_reply}
            title={t('jobs.ai_reply.title')}
            body={t('jobs.ai_reply.body')}
            chosen={
              aiEverywhere || choice('ai_reply') === DEFAULT
                ? null
                : numberOf('ai_reply')
            }
            numbers={numbers}
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 sm:justify-end">
              <span className="text-foreground min-w-0 truncate text-sm">
                {aiEverywhere
                  ? t('everyNumber')
                  : choice('ai_reply') === DEFAULT
                    ? t('useDefault', { name: channelDisplayName(usual) })
                    : optionName(numberOf('ai_reply'))}
              </span>
              <Button size="sm" variant="outline" onClick={onOpenAi}>
                {t('aiChange')}
              </Button>
            </div>
          </Rule>
          {dirty ? (
            <div className="border-border bg-card sticky bottom-0 flex flex-wrap items-center gap-3 rounded-b-xl border-t px-4 py-3">
              <p className="text-foreground min-w-0 flex-1 text-sm">
                {t('unsaved')}
              </p>
              <Button
                variant="ghost"
                disabled={saving}
                onClick={() => {
                  setChanged({});
                  setNewDefault(null);
                }}
              >
                {t('discard')}
              </Button>
              <Button onClick={() => void save()} disabled={saving}>
                {saving ? <Loader2 className="size-4 animate-spin" /> : null}
                {t('save')}
              </Button>
            </div>
          ) : null}
        </Panel>
      )}

      <Fold
        icon={ShieldCheck}
        title={tProtection('title')}
        hint={tProtection('description')}
      >
        <SendProtection />
      </Fold>
    </div>
  );
}

/** One line: what is sent, and the number it goes out from. */
function Rule({
  job = null,
  icon: Icon,
  title,
  body,
  chosen,
  numbers,
  children,
}: {
  /** Null: the default number's own line. */
  job?: Job | null;
  icon: LucideIcon;
  title: string;
  body: string;
  /** The number to warn about when it is down; null: nothing to say. */
  chosen: NumberRow | null;
  numbers: readonly NumberRow[];
  children: ReactNode;
}) {
  const t = useTranslations('Settings.waRules');
  const down = chosen !== null && isNumberDown(chosen);
  const other = down ? takesOver(chosen, numbers, {}, job) : null;
  return (
    <div className="border-border grid gap-x-6 gap-y-2.5 border-t px-4 py-3.5 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_17rem] sm:items-center">
      <div className="flex min-w-0 items-start gap-3">
        <span className="bg-card-2 text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-lg">
          <Icon aria-hidden className="size-4" />
        </span>
        <div className="min-w-0">
          <p className="text-foreground text-sm font-medium">{title}</p>
          <p className="text-muted-foreground mt-0.5 text-xs">{body}</p>
        </div>
      </div>
      <div className="min-w-0">{children}</div>
      {down ? (
        <p className="text-warning flex items-start gap-1.5 ps-11 text-xs sm:col-span-2">
          <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
          {other
            ? t('down.standIn', {
                name: channelDisplayName(chosen),
                other: channelDisplayName(other),
              })
            : t('down.none', { name: channelDisplayName(chosen) })}
        </p>
      ) : null}
    </div>
  );
}

function NumberPicker({
  label,
  value,
  disabled,
  text,
  options,
  onChange,
}: {
  label: string;
  value: string;
  /** While a save runs: its answer would put a new choice back. */
  disabled: boolean;
  text: string;
  options: { id: string; name: string }[];
  onChange: (id: string) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => next && onChange(next)}
      disabled={disabled}
    >
      <SelectTrigger aria-label={label} className="w-full">
        <SelectValue>{text}</SelectValue>
      </SelectTrigger>
      {/* As wide as the longest line: "not working" stands at its end. */}
      <SelectContent className="w-auto max-w-(--available-width) min-w-(--anchor-width)">
        {options.map((option) => (
          <SelectItem key={option.id} value={option.id}>
            {option.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function SectionLink({
  section,
  onOpen,
  children,
}: {
  section: SettingsSection;
  onOpen: (section: SettingsSection) => void;
  children: ReactNode;
}) {
  return (
    <Button
      size="sm"
      variant="outline"
      render={<a href={settingsHref(section)} />}
      nativeButton={false}
      onClick={(e) => {
        if (!isPlainClick(e)) return;
        e.preventDefault();
        onOpen(section);
      }}
    >
      {children}
    </Button>
  );
}
