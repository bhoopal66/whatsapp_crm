'use client';

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BadgeCheck,
  Check,
  ChevronLeft,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  Loader2,
  Pencil,
  RefreshCw,
  Reply,
  Settings2,
  Star,
  Trash2,
  TriangleAlert,
  UsersRound,
  X,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatPhoneDisplay } from '@/lib/contacts/phone-format';
import { cn } from '@/lib/utils';
import {
  MAX_CHANNEL_LABEL_LEN,
  channelDisplayName,
} from '@/lib/whatsapp/channel-management';
import {
  checkLines,
  jobsOf,
  limitHolds,
  limitLevel,
  numberPhone,
  numberState,
  otherAppOf,
  statusSince,
  todayOf,
  type CheckLine,
  type NumberProblem,
  type NumberRow,
} from '@/lib/whatsapp/number-overview';
import { openToAll } from '@/lib/whatsapp/spread';

import { MetaChannelConfig } from '../meta-channel-config';
import { isPlainClick, settingsHref } from '../settings-nav';
import type { SettingsSection } from '../settings-sections';
import { AccessCard, useAccessText } from './access-card';
import { ProblemRow } from './hub-overview';
import { MetaHealth } from './meta-health';
import { NumberNote } from './number-note';
import { DefaultBadge } from './numbers-list';
import {
  Figure,
  Fold,
  JOB_ICONS,
  LimitMeter,
  Panel,
  StatusPill,
  useWhen,
} from './parts';
import type { NumberHub } from './use-number-hub';
import { WhapiConnection } from './whapi-connection';

/** One number's own page: is it working, how busy, who, what, settings. */
export function NumberDetail({
  hub,
  row,
  defaultRow,
  problem,
  settingsOpen,
  onSettingsOpenChange,
  onBack,
  onFix,
  onAccess,
  onRemove,
  onOpenSection,
}: {
  hub: NumberHub;
  row: NumberRow;
  /** The default number, which may be this one. */
  defaultRow: NumberRow | null;
  problem: NumberProblem | null;
  settingsOpen: boolean;
  onSettingsOpenChange: (open: boolean) => void;
  onBack: () => void;
  onFix: (problem: NumberProblem) => void;
  onAccess: () => void;
  onRemove: () => void;
  onOpenSection: (section: SettingsSection) => void;
}) {
  const t = useTranslations('Settings.waHub');
  const check = hub.checks[row.id];
  const state = numberState(row, check);
  const phone = numberPhone(row, check);
  const chats = row.conversation_count;
  const facts: ReactNode[] = [
    phone ? (
      <bdi dir="ltr" className="tabular-nums">
        {formatPhoneDisplay(phone)}
      </bdi>
    ) : null,
    t(`kind.${row.provider}`),
    chats === null ? null : t('chats', { count: chats }),
    check?.profileName ? t('shownAs', { name: check.profileName }) : null,
  ].filter((fact) => fact !== null);

  return (
    <div className="space-y-4">
      <div>
        <a
          href={settingsHref('whatsapp')}
          onClick={(e) => {
            if (!isPlainClick(e)) return;
            e.preventDefault();
            onBack();
          }}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 mb-3 inline-flex items-center gap-1 rounded-md text-sm outline-none focus-visible:ring-3"
        >
          <ChevronLeft aria-hidden className="size-4 rtl:rotate-180" />
          {t('allNumbers')}
        </a>
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1 basis-64">
            <NumberName row={row} hub={hub} />
            <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              <StatusPill state={state} />
              {facts.map((fact, i) => (
                <Fragment key={i}>
                  {i > 0 ? <span aria-hidden>·</span> : null}
                  <span>{fact}</span>
                </Fragment>
              ))}
            </p>
            <NumberNote
              name={channelDisplayName(row)}
              note={row.note}
              onSave={async (note) =>
                (await hub.patch(row, { note })) === 'saved'
              }
              className="mt-2"
            />
          </div>
          <Button
            variant="outline"
            onClick={() => void hub.recheck(row)}
            disabled={hub.checking}
          >
            <RefreshCw
              aria-hidden
              className={cn('size-4', hub.checking && 'animate-spin')}
            />
            {hub.checking ? t('checkingNow') : t('checkNow')}
          </Button>
        </div>
      </div>

      <Health row={row} hub={hub} problem={problem} onFix={onFix} />

      <div className="grid gap-4 lg:grid-cols-2">
        <Today row={row} hub={hub} />
        <AccessCard row={row} hub={hub} onChange={onAccess} />
      </div>

      <GoesOut row={row} hub={hub} onOpenSection={onOpenSection} />

      {row.provider === 'openwa' ? null : (
        <Fold
          id="wa-connection"
          icon={Settings2}
          title={t('connection.title')}
          hint={t(`connection.hint.${row.provider}`)}
          open={settingsOpen}
          onOpenChange={onSettingsOpenChange}
        >
          {row.provider === 'whapi' ? (
            <WhapiConnection
              // A save elsewhere can change the stored channel id.
              key={row.phone_number_id}
              row={row}
              check={check}
              onSaved={() => void hub.refresh()}
              onKeepsFiles={(on) =>
                hub.showSaved((rows) =>
                  rows.map((n) =>
                    n.id === row.id ? { ...n, mirror_inbound_media: on } : n
                  )
                )
              }
            />
          ) : (
            <div className="space-y-8">
              <MetaChannelConfig onSaved={() => void hub.refresh()} />
              <MetaHealth />
            </div>
          )}
        </Fold>
      )}

      <Manage row={row} hub={hub} defaultRow={defaultRow} onRemove={onRemove} />
    </div>
  );
}

/** The number's name, changed in place. */
function NumberName({ row, hub }: { row: NumberRow; hub: NumberHub }) {
  const t = useTranslations('Settings.numbers');
  const [draft, setDraft] = useState<string | null>(null);
  const saving = hub.busyId === row.id;

  // The form takes the focus away with it: back to the button it came from.
  const editing = draft !== null;
  const wasEditing = useRef(false);
  const pencil = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (
      wasEditing.current &&
      !editing &&
      document.activeElement === document.body
    ) {
      pencil.current?.focus();
    }
    wasEditing.current = editing;
  }, [editing]);

  async function save(value: string) {
    // Same normalisation the server applies (normalizeChannelLabel), so
    // the name shown after saving is the name that was stored.
    const next = value.trim().replace(/\s+/g, ' ');
    if (!next || next === row.label) {
      setDraft(null);
      return;
    }
    if ((await hub.patch(row, { label: next })) !== 'saved') return;
    toast.success(t('renamed', { name: next }));
    setDraft(null);
  }

  if (draft === null) {
    return (
      <div className="flex min-w-0 items-center gap-2">
        <h2
          id="wa-number-title"
          tabIndex={-1}
          className="text-foreground truncate text-lg font-semibold tracking-tight outline-none"
        >
          {channelDisplayName(row)}
        </h2>
        <Button
          ref={pencil}
          size="icon-sm"
          variant="ghost"
          onClick={() => setDraft(row.label ?? '')}
          title={t('rename')}
          aria-label={t('rename')}
          className="text-muted-foreground"
        >
          <Pencil className="size-3.5" />
        </Button>
        {row.is_primary && !hub.shared ? <DefaultBadge /> : null}
      </div>
    );
  }
  return (
    <form
      className="flex max-w-sm items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        void save(draft);
      }}
    >
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        maxLength={MAX_CHANNEL_LABEL_LEN}
        placeholder={t('namePlaceholder')}
        aria-label={t('nameLabel')}
        autoFocus
        onKeyDown={(e) => {
          if (e.key === 'Escape') setDraft(null);
        }}
      />
      <Button
        type="submit"
        size="icon"
        variant="ghost"
        disabled={saving}
        title={t('saveName')}
        aria-label={t('saveName')}
      >
        {saving ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <Check className="size-4" />
        )}
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        onClick={() => setDraft(null)}
        title={t('cancel')}
        aria-label={t('cancel')}
      >
        <X className="size-4" />
      </Button>
    </form>
  );
}

const LINE_LOOK = {
  good: { icon: CircleCheck, tone: 'text-success' },
  warn: { icon: TriangleAlert, tone: 'text-warning' },
  bad: { icon: CircleAlert, tone: 'text-destructive' },
  open: { icon: CircleHelp, tone: 'text-muted-foreground' },
} as const;

/** "Is it working?": what was looked at, and what came out of it. */
function Health({
  row,
  hub,
  problem,
  onFix,
}: {
  row: NumberRow;
  hub: NumberHub;
  problem: NumberProblem | null;
  onFix: (problem: NumberProblem) => void;
}) {
  const t = useTranslations('Settings.waHub.health');
  const tProblem = useTranslations('Settings.waHub.problem');
  const when = useWhen();
  const check = hub.checks[row.id];
  const state = numberState(row, check);
  const since = statusSince(row, check);

  function say(line: CheckLine): { title: string; body?: string } {
    switch (line.about) {
      case 'linked':
        if (line.result === 'open') {
          return state === 'reconnecting'
            ? { title: t('starting'), body: t('startingBody') }
            : state === 'checking'
              ? { title: t('asking') }
              : {
                  title: t('noAnswer'),
                  body: check?.message || t('noAnswerBody'),
                };
        }
        return {
          title: t('linked'),
          body: since ? t('since', { when: when.long(since) }) : undefined,
        };
      case 'receives':
        return { title: t('receives') };
      case 'other_app':
        return line.result === 'good'
          ? { title: t('noOtherApp') }
          : {
              title: t('otherApp'),
              body: tProblem('other_app.body', {
                address: otherAppOf(check) ?? '',
              }),
            };
      case 'quality': {
        const rating = check?.quality?.toUpperCase();
        return rating === 'GREEN' || rating === 'YELLOW' || rating === 'RED'
          ? {
              title: t(`quality.${rating}`),
              body: rating === 'GREEN' ? undefined : t('qualityBody'),
            }
          : { title: t('quality.open') };
      }
      default: {
        const unknown: never = line.about;
        return unknown;
      }
    }
  }

  return (
    <Panel labelledBy="wa-number-health">
      <h3
        id="wa-number-health"
        className="text-foreground px-4 pt-4 text-sm font-semibold"
      >
        {t('title')}
      </h3>
      <ul className="divide-border divide-y pb-1" aria-live="polite">
        {checkLines(row, check).map((line) => {
          // What stopped the number reads, and is put right, as on the list.
          if (line.result === 'bad' && problem?.stopped) {
            return (
              <ProblemRow
                key={line.about}
                problem={problem}
                holds={limitHolds(hub.report)}
                onFix={() => onFix(problem)}
              />
            );
          }
          const { icon: Icon, tone } = LINE_LOOK[line.result];
          const { title, body } = say(line);
          return (
            <li key={line.about} className="flex items-start gap-3 px-4 py-3">
              <Icon
                aria-hidden
                className={cn('mt-0.5 size-4 shrink-0', tone)}
              />
              <div className="min-w-0">
                <p className="text-foreground text-sm">{title}</p>
                {body ? (
                  <p className="text-muted-foreground mt-0.5 max-w-[75ch] text-xs">
                    {body}
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function Today({ row, hub }: { row: NumberRow; hub: NumberHub }) {
  const t = useTranslations('Settings.waHub');
  const today = todayOf(hub.report, row.id);
  const loading = hub.extrasLoading;
  const limited = today !== null && today.limit !== null;
  const level = today ? limitLevel(today) : 'fine';

  let note: ReactNode = null;
  if (today && limited) {
    note = (
      <>
        {level === 'reached'
          ? `${t(limitHolds(hub.report) ? 'problem.limit_reached.holds' : 'problem.limit_reached.body')} `
          : null}
        {t('limit.why')} {today.warmingUp ? `${t('limit.newNumber')} ` : null}
        <Link
          href="/team-activity"
          className="text-primary whitespace-nowrap hover:underline"
        >
          {t('limit.change')}
        </Link>
      </>
    );
  } else if (today) {
    note = t('limit.official');
  }

  return (
    <Panel labelledBy="wa-number-today" className="p-4">
      <h3
        id="wa-number-today"
        className="text-foreground text-sm font-semibold"
      >
        {t('today.title')}
      </h3>
      {!today && !loading ? (
        <p className="text-muted-foreground mt-2 text-sm">{t('today.none')}</p>
      ) : (
        <>
          <dl
            className={cn(
              'mt-3 grid gap-3',
              limited || loading ? 'grid-cols-3' : 'grid-cols-2'
            )}
          >
            <Figure
              label={t('today.received')}
              value={today?.received}
              loading={!today}
            />
            <Figure
              label={t('today.sent')}
              value={today?.sent}
              loading={!today}
            />
            {limited || !today ? null : (
              <Figure label={t('today.newChats')} value={today.newChats} />
            )}
            <Figure
              label={t('today.failed')}
              value={today?.failed}
              loading={!today}
              warn={(today?.failed ?? 0) > 0}
            />
          </dl>
          {today && limited ? (
            <div className="mt-4">
              <p className="flex items-baseline justify-between gap-3 text-sm">
                <span className="text-muted-foreground">
                  {t('today.newChats')}
                </span>
                <span
                  className={cn(
                    'font-medium tabular-nums',
                    level === 'reached'
                      ? 'text-destructive'
                      : level === 'near'
                        ? 'text-warning'
                        : 'text-foreground'
                  )}
                >
                  {t('ofLimit', {
                    count: today.newChats,
                    limit: today.limit ?? 0,
                  })}
                </span>
              </p>
              <LimitMeter today={today} className="mt-1.5 h-2" />
            </div>
          ) : null}
          {note ? (
            <p className="text-muted-foreground mt-3 text-xs">{note}</p>
          ) : null}
        </>
      )}
    </Panel>
  );
}

/** What is sent from this number, beside the replies to its own chats. */
function GoesOut({
  row,
  hub,
  onOpenSection,
}: {
  row: NumberRow;
  hub: NumberHub;
  onOpenSection: (section: SettingsSection) => void;
}) {
  const t = useTranslations('Settings.waHub.goesOut');
  const tRules = useTranslations('Settings.waRules');
  const access = useAccessText(row, hub);
  // Limited to certain people, it shares only their new chats.
  const forAll = openToAll(hub.numbers ?? []).some((n) => n.id === row.id);
  const items: { key: string; icon: LucideIcon; text: string }[] = [
    { key: 'replies', icon: Reply, text: t('replies') },
    ...(access.shared || access.adminsOnly
      ? []
      : [
          {
            key: 'people',
            icon: UsersRound,
            text: t('people', { count: access.count }),
          },
        ]),
    ...jobsOf(
      row.id,
      hub.routes ?? [],
      forAll ? hub.shared : null,
      hub.aiNumbers
    ).map((job) => ({
      key: job,
      icon: JOB_ICONS[job],
      text: tRules(`jobs.${job}.title`),
    })),
  ];
  return (
    <Panel labelledBy="wa-number-goes-out" className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          id="wa-number-goes-out"
          className="text-foreground text-sm font-semibold"
        >
          {t('title')}
        </h3>
        <Button
          size="sm"
          variant="outline"
          render={<a href={settingsHref('routing')} />}
          nativeButton={false}
          onClick={(e) => {
            if (!isPlainClick(e)) return;
            e.preventDefault();
            onOpenSection('routing');
          }}
        >
          {t('change')}
        </Button>
      </div>
      <ul className="mt-2.5 flex flex-wrap gap-2">
        {items.map(({ key, icon: Icon, text }) => (
          <li
            key={key}
            className="bg-card-2 text-foreground inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm"
          >
            <Icon aria-hidden className="text-muted-foreground size-4" />
            {text}
          </li>
        ))}
        {hub.routes === null && hub.extrasLoading ? (
          <li
            aria-hidden
            className="bg-muted h-8 w-36 animate-pulse rounded-lg"
          />
        ) : null}
      </ul>
      {hub.shared?.includes(row.id) ? (
        <p className="text-muted-foreground mt-2.5 text-xs">
          {t(forAll ? 'shared' : 'sharedLimited')}
        </p>
      ) : null}
      {/* Not known is not the same as "nothing else". */}
      {hub.routes === null && !hub.extrasLoading ? (
        <p className="text-warning mt-2.5 text-xs">{tRules('loadFailed')}</p>
      ) : null}
    </Panel>
  );
}

function Manage({
  row,
  hub,
  defaultRow,
  onRemove,
}: {
  row: NumberRow;
  hub: NumberHub;
  defaultRow: NumberRow | null;
  onRemove: () => void;
}) {
  const t = useTranslations('Settings.waHub.manage');
  const tNumbers = useTranslations('Settings.numbers');
  const name = channelDisplayName(row);
  // While the phones share the work, no number is the default on its own.
  const isDefault = row.is_primary && !hub.shared;

  async function makeDefault() {
    if ((await hub.patch(row, { is_primary: true })) !== 'saved') return;
    toast.success(tNumbers('madeDefault', { name }));
    // What goes out from which number follows the default.
    void hub.loadExtras(true);
  }

  return (
    <Panel labelledBy="wa-number-manage">
      <h3 id="wa-number-manage" className="sr-only">
        {t('title', { name })}
      </h3>
      <ul className="divide-border divide-y">
        <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <div className="min-w-0 flex-1 basis-64">
            <p className="text-foreground text-sm font-medium">
              {t('default')}
            </p>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {isDefault
                ? t('isDefault')
                : hub.shared
                  ? t('shared')
                  : t('notDefault', {
                      name: defaultRow ? channelDisplayName(defaultRow) : '–',
                    })}
            </p>
          </div>
          {isDefault ? (
            <span className="text-success inline-flex items-center gap-1.5 text-sm">
              <BadgeCheck aria-hidden className="size-4" />
              {t('current')}
            </span>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={hub.busyId !== null}
              onClick={() => void makeDefault()}
            >
              <Star className="size-4" />
              {tNumbers('makeDefault')}
            </Button>
          )}
        </li>
        <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <div className="min-w-0 flex-1 basis-64">
            <p className="text-foreground text-sm font-medium">{t('remove')}</p>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {t('removeBody')}
            </p>
          </div>
          <Button size="sm" variant="destructive" onClick={onRemove}>
            <Trash2 className="size-4" />
            {tNumbers('remove')}
          </Button>
        </li>
      </ul>
    </Panel>
  );
}
