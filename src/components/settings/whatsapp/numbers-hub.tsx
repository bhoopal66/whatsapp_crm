'use client';

// ============================================================
// Settings → WhatsApp → Numbers.
//
// One place for everything about the WhatsApp numbers: whether they work
// and what to do when one does not, how busy each is, who uses it, and
// linking another. The list first; `?channel=<id>` is a number's own page
// (`meta`: the official one, also before it exists).
//
// Every dialog lives here, so a fix starts the same way from the list and
// from the number's page.
// ============================================================

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, MessageCircle, Plus } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { ErrorState } from '@/components/dashboard/error-state';
import { Button } from '@/components/ui/button';
import { channelDisplayName } from '@/lib/whatsapp/channel-management';
import {
  fixAfterCheck,
  problemsOf,
  splitNumbers,
  statusSince,
  summaryOf,
  supportMessage,
  todayTotals,
  type NumberCheck,
  type NumberFix,
  type NumberProblem,
  type NumberRow,
} from '@/lib/whatsapp/number-overview';

import { MetaChannelConfig } from '../meta-channel-config';
import { OpenWAConnectDialog } from '../openwa-connect-dialog';
import { isPlainClick, settingsHref } from '../settings-nav';
import { SettingsPanelHead } from '../settings-panel-head';
import type { SettingsSection } from '../settings-sections';
import { AccessDialog } from './access-dialog';
import { HubOverview, LIST_TITLE } from './hub-overview';
import { LinkNumberDialog, LinkOptions, type LinkWays } from './link-number';
import { NumberDetail } from './number-detail';
import { NumbersList } from './numbers-list';
import { Panel } from './parts';
import {
  AutomationNumberLine,
  OWN_NUMBERS,
  PersonalNumbers,
} from './personal-numbers';
import { RemoveDialog } from './remove-dialog';
import { useNumberAccess } from './use-number-access';
import { invalidateNumberCaches, useNumberHub } from './use-number-hub';
import { WhapiFixDialog, type WhapiFix } from './whapi-fix-dialog';

/** What the dialog for Whapi shows for this fix; null when the fix is elsewhere. */
function whapiFixOf(
  row: NumberRow,
  fix: NumberFix | null,
  check: NumberCheck | undefined
): WhapiFix | null {
  switch (fix) {
    case 'whapi':
    case 'renew':
      return { row, kind: fix };
    case 'support':
    case 'appeal':
      return {
        row,
        kind: fix,
        message: supportMessage(row, check, statusSince(row, check)),
      };
    default:
      return null;
  }
}

/** `?channel=meta`: the official number, whether or not there is one yet. */
const OFFICIAL = 'meta';

/** The page's address, changed as a link would: Back leads out again. */
function goTo(change: (params: URLSearchParams) => void, replace = false) {
  const params = new URLSearchParams(window.location.search);
  params.set('tab', 'whatsapp');
  change(params);
  const url = `/settings?${params.toString()}`;
  // The History API, not the router: see settings/page.tsx.
  if (replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
}

export function NumbersHub({
  onOpenSection,
}: {
  onOpenSection: (section: SettingsSection) => void;
}) {
  const t = useTranslations('Settings.waHub');
  const query = useSearchParams();
  const channel = query.get('channel');
  // `?add=1` (an old link) opens "Link a number", once.
  const askedToLink = query.get('add') === '1';
  const hub = useNumberHub();
  const access = useNumberAccess(hub);

  const [linkStep, setLinkStep] = useState<'ways' | 'whapi' | null>(
    askedToLink ? 'ways' : null
  );
  const [scanning, setScanning] = useState(false);
  const [rescanId, setRescanId] = useState<string | null>(null);
  const [whapiFix, setWhapiFix] = useState<WhapiFix | null>(null);
  const [removing, setRemoving] = useState<NumberRow | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    if (askedToLink) goTo((params) => params.delete('add'), true);
  }, [askedToLink]);

  const { numbers, checks, report, shared } = hub;
  const { company, personal } = useMemo(
    () => splitNumbers(numbers ?? []),
    [numbers]
  );
  const problems = useMemo(
    () => problemsOf({ numbers: company, checks, report, shared }),
    [company, checks, report, shared]
  );
  const official = company.find((n) => n.provider === 'meta') ?? null;
  const shown =
    channel === OFFICIAL
      ? official
      : (company.find((n) => n.id === channel) ?? null);
  const connectOfficial = channel === OFFICIAL && !official;
  const rescan = company.find((n) => n.id === rescanId) ?? null;
  const view = connectOfficial ? OFFICIAL : (shown?.id ?? null);

  // A page opens at its top with the focus on its name; back on the list,
  // the number just left has it, or the list's title when it is not there.
  const topRef = useRef<HTMLDivElement>(null);
  const lastView = useRef<string | null | undefined>(undefined);
  const toSettings = useRef(false);
  const loaded = numbers !== null;
  useEffect(() => {
    if (!loaded) return;
    const before = lastView.current;
    lastView.current = view;
    if (before === undefined && !toSettings.current) return;
    if (before === view) return;
    if (toSettings.current) {
      toSettings.current = false;
      showSettings();
      return;
    }
    topRef.current?.scrollIntoView({ block: 'start' });
    const target = view
      ? document.getElementById('wa-number-title')
      : (document.querySelector<HTMLElement>(
          `[data-number="${CSS.escape(before ?? '')}"]`
        ) ?? document.getElementById(LIST_TITLE));
    target?.focus({ preventScroll: view !== null });
  }, [view, loaded]);

  function openNumber(id: string) {
    setSettingsOpen(false);
    goTo((params) => params.set('channel', id));
  }

  function openList(replace = false) {
    goTo((params) => params.delete('channel'), replace);
  }

  function fix(problem: NumberProblem) {
    const { number } = problem;
    switch (problem.fix) {
      case 'scan':
        setRescanId(number.id);
        return;
      case 'whapi':
      case 'renew':
      case 'support':
      case 'appeal':
        setWhapiFix(whapiFixOf(number, problem.fix, checks[number.id]));
        return;
      case 'settings':
        setSettingsOpen(true);
        if (view === number.id) {
          // Already there: only the fold has to open and come into view.
          requestAnimationFrame(showSettings);
          return;
        }
        toSettings.current = true;
        goTo((params) => params.set('channel', number.id));
        return;
      case null:
        openNumber(number.id);
        return;
      default: {
        const unknown: never = problem.fix;
        return unknown;
      }
    }
  }

  // A channel that was restarted may need a scan now: its dialog follows.
  async function checkAgain(row: NumberRow): Promise<NumberCheck> {
    const check = await hub.recheck(row);
    const next = whapiFixOf(row, fixAfterCheck(row, check), check);
    setWhapiFix((open) => (open?.row.id === row.id ? (next ?? open) : open));
    return check;
  }

  const ways: LinkWays = {
    canScan: hub.automation?.configured !== false,
    hasOfficial: official !== null,
    onScan: () => {
      setLinkStep(null);
      setScanning(true);
    },
    onWhapi: () => setLinkStep('whapi'),
    onOfficial: () => {
      setLinkStep(null);
      openNumber(OFFICIAL);
    },
  };

  const onLinkChanged = () => {
    invalidateNumberCaches();
    void hub.refresh(true);
    // The first number does every job, and is the default.
    void hub.loadExtras(true);
  };

  let page;
  if (numbers === null) {
    page = hub.loadFailed ? (
      <>
        <Head />
        <ErrorState
          message={t('loadFailed')}
          onRetry={() => void hub.refresh()}
        />
      </>
    ) : (
      <>
        <Head />
        <div className="space-y-4" aria-busy="true">
          <div className="bg-muted/60 h-40 animate-pulse rounded-xl" />
          <div className="bg-muted/60 h-64 animate-pulse rounded-xl" />
        </div>
      </>
    );
  } else if (connectOfficial) {
    page = (
      <ConnectOfficial onBack={() => openList()} onSaved={onLinkChanged} />
    );
  } else if (shown) {
    page = (
      <NumberDetail
        key={shown.id}
        hub={hub}
        row={shown}
        defaultRow={company.find((n) => n.is_primary) ?? null}
        problem={problems.find((p) => p.number.id === shown.id) ?? null}
        settingsOpen={settingsOpen}
        onSettingsOpenChange={setSettingsOpen}
        onBack={() => openList()}
        onFix={fix}
        onAccess={() => access.open(shown)}
        onRemove={() => setRemoving(shown)}
        onOpenSection={onOpenSection}
      />
    );
  } else {
    page = (
      <>
        <Head
          action={
            company.length > 0 ? (
              <Button onClick={() => setLinkStep('ways')}>
                <Plus className="size-4" />
                {t('link.title')}
              </Button>
            ) : undefined
          }
        />
        <div className="space-y-6">
          {company.length > 0 ? (
            <>
              <HubOverview
                summary={summaryOf(company, checks)}
                problems={problems}
                totals={todayTotals(report, company)}
                totalsLoading={hub.extrasLoading}
                report={report}
                checking={hub.checking}
                checkedAt={hub.checkedAt}
                onCheck={() => void hub.checkNow()}
                onFix={fix}
                onOpen={openNumber}
              />
              <NumbersList hub={hub} numbers={company} onOpen={openNumber} />
            </>
          ) : (
            <Panel
              labelledBy={LIST_TITLE}
              className="mx-auto max-w-2xl p-6 text-center"
            >
              <span className="bg-primary-soft text-primary mx-auto flex size-12 items-center justify-center rounded-full">
                <MessageCircle aria-hidden className="size-6" />
              </span>
              <h3
                id={LIST_TITLE}
                tabIndex={-1}
                className="text-foreground mt-3 text-base font-semibold outline-none"
              >
                {t('empty.title')}
              </h3>
              <p className="text-muted-foreground mx-auto mt-1 mb-5 max-w-md text-sm">
                {t('empty.body')}
              </p>
              <LinkOptions {...ways} />
            </Panel>
          )}
          {personal.length > 0 ? (
            <PersonalNumbers
              hub={hub}
              numbers={personal}
              onRemove={setRemoving}
            />
          ) : null}
          <AutomationNumberLine hub={hub} onOpenSection={onOpenSection} />
        </div>
      </>
    );
  }

  return (
    <div
      ref={topRef}
      className="animate-in fade-in-50 scroll-mt-6 duration-200"
    >
      {page}

      <AccessDialog hub={hub} access={access} />

      <LinkNumberDialog
        step={linkStep}
        onStep={setLinkStep}
        ways={ways}
        onLinked={(id) => {
          // Only the address: the page opens once the list has the number.
          if (id) openNumber(id);
          onLinkChanged();
        }}
      />

      <OpenWAConnectDialog
        open={scanning}
        onOpenChange={setScanning}
        onChanged={onLinkChanged}
      />
      <OpenWAConnectDialog
        open={rescanId !== null}
        onOpenChange={(open) => !open && setRescanId(null)}
        relinkConfigId={rescanId}
        title={t('whapiFix.whapi.title', {
          name: rescan ? channelDisplayName(rescan) : '',
        })}
        onChanged={onLinkChanged}
      />

      <WhapiFixDialog
        fix={whapiFix}
        onClose={() => setWhapiFix(null)}
        onCheck={checkAgain}
      />

      <RemoveDialog
        row={removing}
        owner={
          removing?.is_personal ? hub.memberName(removing.user_id ?? '') : null
        }
        onClose={() => setRemoving(null)}
        onRemoved={(row) => {
          hub.showSaved((rows) => rows.filter((n) => n.id !== row.id));
          if (view === row.id) openList(true);
          void hub.loadExtras(true);
        }}
        focusAfter={titleAbove}
      />
    </div>
  );
}

function showSettings() {
  const fold = document.getElementById('wa-connection');
  fold?.querySelector('summary')?.focus({ preventScroll: true });
  fold?.scrollIntoView({ block: 'start' });
}

/** The title of the part a removed number was in. */
function titleAbove(row: NumberRow): HTMLElement | null {
  return (
    (row.is_personal
      ? document.querySelector<HTMLElement>(`#${OWN_NUMBERS} summary`)
      : null) ?? document.getElementById(LIST_TITLE)
  );
}

function Head({ action }: { action?: React.ReactNode }) {
  const t = useTranslations('Settings.waHub');
  return (
    <SettingsPanelHead
      title={t('title')}
      description={t('description')}
      action={action}
    />
  );
}

/** The official number before there is one: what it means, and its form. */
function ConnectOfficial({
  onBack,
  onSaved,
}: {
  onBack: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('Settings.waHub');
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
        <h2
          id="wa-number-title"
          tabIndex={-1}
          className="text-foreground text-lg font-semibold tracking-tight outline-none"
        >
          {t('link.official.title')}
        </h2>
        <p className="text-muted-foreground mt-1 max-w-[70ch] text-sm">
          {t('link.official.body')}
        </p>
      </div>
      <Panel className="p-4">
        <MetaChannelConfig onSaved={onSaved} />
      </Panel>
    </div>
  );
}
