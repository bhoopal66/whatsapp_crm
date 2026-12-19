'use client';

import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { safeBroadcastReturnPath } from '@/lib/broadcasts/return-path';
import { useTranslations } from 'next-intl';
import dynamic from 'next/dynamic';

import { useAuth } from '@/hooks/use-auth';
import {
  SettingsMenuButton,
  SettingsNav,
} from '@/components/settings/settings-nav';
import { SettingsOverview } from '@/components/settings/settings-overview';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import {
  aiTabParam,
  inAppLeaveTarget,
  leavesAiArea,
  resolveSettingsLocation,
  settingsParamsFor,
  visibleCategories,
  type SettingsSection,
} from '@/components/settings/settings-sections';
import { canEditSettings } from '@/lib/auth/roles';
import { resolveAgentTab, type AgentTab } from '@/lib/ai/agent-tabs';

// Only one panel is ever on screen, but importing all fifteen
// statically shipped every one of them (~8.5k lines, recharts included
// via the costs panel) in the settings route's first chunk. Each panel
// now loads on demand; Overview, the landing section, stays eager.
function PanelLoading() {
  return (
    <div className="space-y-3" aria-busy="true">
      <div className="bg-muted h-6 w-48 animate-pulse rounded" />
      <div className="bg-muted/50 h-40 w-full animate-pulse rounded-xl" />
    </div>
  );
}

const ProfileForm = dynamic(
  () => import('@/components/settings/profile-form').then((m) => m.ProfileForm),
  { loading: PanelLoading }
);
const MyWhatsAppCard = dynamic(() =>
  import('@/components/settings/my-whatsapp-card').then((m) => m.MyWhatsAppCard)
);
const WorkspacesPanel = dynamic(
  () =>
    import('@/components/settings/workspaces-panel').then(
      (m) => m.WorkspacesPanel
    ),
  { loading: PanelLoading }
);
const SecurityPanel = dynamic(
  () =>
    import('@/components/settings/security-panel').then((m) => m.SecurityPanel),
  { loading: PanelLoading }
);
const AppearancePanel = dynamic(
  () =>
    import('@/components/settings/appearance-panel').then(
      (m) => m.AppearancePanel
    ),
  { loading: PanelLoading }
);
const NotificationsSettings = dynamic(
  () =>
    import('@/components/settings/notifications-settings').then(
      (m) => m.NotificationsSettings
    ),
  { loading: PanelLoading }
);
const WhapiNumberPanels = dynamic(
  () =>
    import('@/components/settings/whapi-number-panels').then(
      (m) => m.WhapiNumberPanels
    ),
  { loading: PanelLoading }
);
const WhatsAppNumbers = dynamic(
  () =>
    import('@/components/settings/whatsapp-numbers').then(
      (m) => m.WhatsAppNumbers
    ),
  { loading: PanelLoading }
);
const MetaChannelConfig = dynamic(
  () =>
    import('@/components/settings/meta-channel-config').then(
      (m) => m.MetaChannelConfig
    ),
  { loading: PanelLoading }
);
const MetaHealthCard = dynamic(
  () =>
    import('@/components/settings/meta-health-card').then(
      (m) => m.MetaHealthCard
    ),
  { loading: PanelLoading }
);
const SendProtectionCard = dynamic(
  () =>
    import('@/components/settings/send-protection-card').then(
      (m) => m.SendProtectionCard
    ),
  { loading: PanelLoading }
);
const WhatsAppRouting = dynamic(
  () =>
    import('@/components/settings/whatsapp-routing').then(
      (m) => m.WhatsAppRouting
    ),
  { loading: PanelLoading }
);
const WhatsAppCosts = dynamic(
  () =>
    import('@/components/settings/whatsapp-costs').then((m) => m.WhatsAppCosts),
  { loading: PanelLoading }
);
const TemplateManager = dynamic(
  () =>
    import('@/components/settings/template-manager').then(
      (m) => m.TemplateManager
    ),
  { loading: PanelLoading }
);
const QuickRepliesManager = dynamic(
  () =>
    import('@/components/settings/quick-replies-manager').then(
      (m) => m.QuickRepliesManager
    ),
  { loading: PanelLoading }
);
const WebFormPanel = dynamic(
  () =>
    import('@/components/settings/web-form-panel').then((m) => m.WebFormPanel),
  { loading: PanelLoading }
);
const ServerMonitorPanel = dynamic(
  () =>
    import('@/components/settings/server-monitor-panel').then(
      (m) => m.ServerMonitorPanel
    ),
  { loading: PanelLoading }
);
const DatabaseStatusPanel = dynamic(
  () =>
    import('@/components/settings/database-status-panel').then(
      (m) => m.DatabaseStatusPanel
    ),
  { loading: PanelLoading }
);
const ChatTagsPanel = dynamic(
  () =>
    import('@/components/settings/chat-tags-panel').then(
      (m) => m.ChatTagsPanel
    ),
  { loading: PanelLoading }
);
const CustomFieldsSettings = dynamic(
  () =>
    import('@/components/settings/custom-fields-panel').then(
      (m) => m.CustomFieldsSettings
    ),
  { loading: PanelLoading }
);
const JourneyBotSettings = dynamic(
  () =>
    import('@/components/settings/journey-bot-settings').then(
      (m) => m.JourneyBotSettings
    ),
  { loading: PanelLoading }
);
const InsightsPanel = dynamic(
  () =>
    import('@/components/settings/insights-panel').then((m) => m.InsightsPanel),
  { loading: PanelLoading }
);
const DealsSettings = dynamic(
  () =>
    import('@/components/settings/deals-settings').then((m) => m.DealsSettings),
  { loading: PanelLoading }
);
const WorkspacePanel = dynamic(
  () =>
    import('@/components/settings/workspace-panel').then(
      (m) => m.WorkspacePanel
    ),
  { loading: PanelLoading }
);
const MembersTab = dynamic(
  () => import('@/components/settings/members-tab').then((m) => m.MembersTab),
  { loading: PanelLoading }
);
const TeamsTab = dynamic(
  () => import('@/components/settings/teams-tab').then((m) => m.TeamsTab),
  { loading: PanelLoading }
);
const DepartmentsPanel = dynamic(
  () =>
    import('@/components/settings/departments-panel').then(
      (m) => m.DepartmentsPanel
    ),
  { loading: PanelLoading }
);
const StaffAlertsPanel = dynamic(
  () =>
    import('@/components/settings/staff-alerts-panel').then(
      (m) => m.StaffAlertsPanel
    ),
  { loading: PanelLoading }
);
const ResponseTimesPanel = dynamic(
  () =>
    import('@/components/settings/response-times-panel').then(
      (m) => m.ResponseTimesPanel
    ),
  { loading: PanelLoading }
);
const ChatAssignmentPanel = dynamic(
  () =>
    import('@/components/settings/chat-assignment-panel').then(
      (m) => m.ChatAssignmentPanel
    ),
  { loading: PanelLoading }
);
const TeamChatSettings = dynamic(
  () =>
    import('@/components/settings/team-chat-settings').then(
      (m) => m.TeamChatSettings
    ),
  { loading: PanelLoading }
);
const ApiKeysSettings = dynamic(
  () =>
    import('@/components/settings/api-keys-settings').then(
      (m) => m.ApiKeysSettings
    ),
  { loading: PanelLoading }
);
const PhoneExtensionsPanel = dynamic(
  () =>
    import('@/components/settings/phone-system/extensions-page').then(
      (m) => m.PhoneExtensionsPanel
    ),
  { loading: PanelLoading }
);
const NotetakerSettingsPanel = dynamic(
  () =>
    import('@/components/notetaker/notetaker-settings-panel').then(
      (m) => m.NotetakerSettingsPanel
    ),
  { loading: PanelLoading }
);
const PhoneSystemPanel = dynamic(
  () =>
    import('@/components/settings/phone-system/phone-system-panel').then(
      (m) => m.PhoneSystemPanel
    ),
  { loading: PanelLoading }
);
const ConsentRetentionPanel = dynamic(
  () =>
    import('@/components/settings/consent-retention-panel').then(
      (m) => m.ConsentRetentionPanel
    ),
  { loading: PanelLoading }
);
const PrivacyPanel = dynamic(
  () =>
    import('@/components/settings/privacy-panel').then((m) => m.PrivacyPanel),
  { loading: PanelLoading }
);
const CaseDeskPanel = dynamic(
  () =>
    import('@/components/settings/case-desk-panel').then(
      (m) => m.CaseDeskPanel
    ),
  { loading: PanelLoading }
);
const DealRoomsPanel = dynamic(
  () =>
    import('@/components/settings/deal-rooms-panel').then(
      (m) => m.DealRoomsPanel
    ),
  { loading: PanelLoading }
);
const CasesSettingsPanel = dynamic(
  () =>
    import('@/components/settings/cases-settings-panel').then(
      (m) => m.CasesSettingsPanel
    ),
  { loading: PanelLoading }
);
const VaultPanel = dynamic(
  () => import('@/components/settings/vault-panel').then((m) => m.VaultPanel),
  { loading: PanelLoading }
);
const AuditLogPanel = dynamic(
  () =>
    import('@/components/settings/audit-log-panel').then(
      (m) => m.AuditLogPanel
    ),
  { loading: PanelLoading }
);
const AiAgentsArea = dynamic(
  () =>
    import('@/components/agents/ai-agents-area').then((m) => m.AiAgentsArea),
  { loading: PanelLoading }
);

// Warms a panel's chunk before it is opened. Each `import()` is written
// out here rather than shared with `dynamic()` above: Next only treats
// a literal inside the `dynamic()` call as preloadable, and the bundler
// resolves both to the same chunk. Keyed by section, so the test can
// check that every panel has one.
const PRELOADERS: Record<
  Exclude<SettingsSection, 'overview'>,
  Array<() => Promise<unknown>>
> = {
  profile: [
    () => import('@/components/settings/profile-form'),
    () => import('@/components/settings/my-whatsapp-card'),
  ],
  workspaces: [() => import('@/components/settings/workspaces-panel')],
  security: [() => import('@/components/settings/security-panel')],
  appearance: [() => import('@/components/settings/appearance-panel')],
  notifications: [() => import('@/components/settings/notifications-settings')],
  whatsapp: [
    () => import('@/components/settings/whapi-number-panels'),
    () => import('@/components/settings/meta-channel-config'),
    () => import('@/components/settings/meta-health-card'),
    () => import('@/components/settings/send-protection-card'),
  ],
  numbers: [() => import('@/components/settings/whatsapp-numbers')],
  routing: [() => import('@/components/settings/whatsapp-routing')],
  costs: [() => import('@/components/settings/whatsapp-costs')],
  templates: [() => import('@/components/settings/template-manager')],
  'deal-rooms': [() => import('@/components/settings/deal-rooms-panel')],
  'quick-replies': [
    () => import('@/components/settings/quick-replies-manager'),
  ],
  'web-form': [() => import('@/components/settings/web-form-panel')],
  'server-monitor': [
    () => import('@/components/settings/server-monitor-panel'),
  ],
  database: [() => import('@/components/settings/database-status-panel')],
  'chat-tags': [() => import('@/components/settings/chat-tags-panel')],
  fields: [() => import('@/components/settings/custom-fields-panel')],
  'journey-bot': [() => import('@/components/settings/journey-bot-settings')],
  'staff-alerts': [() => import('@/components/settings/staff-alerts-panel')],
  insights: [() => import('@/components/settings/insights-panel')],
  deals: [() => import('@/components/settings/deals-settings')],
  'response-times': [
    () => import('@/components/settings/response-times-panel'),
  ],
  'chat-assignment': [
    () => import('@/components/settings/chat-assignment-panel'),
  ],
  workspace: [() => import('@/components/settings/workspace-panel')],
  members: [() => import('@/components/settings/members-tab')],
  teams: [() => import('@/components/settings/teams-tab')],
  departments: [() => import('@/components/settings/departments-panel')],
  'team-chat': [() => import('@/components/settings/team-chat-settings')],
  cases: [() => import('@/components/settings/cases-settings-panel')],
  'case-desk': [() => import('@/components/settings/case-desk-panel')],
  vault: [() => import('@/components/settings/vault-panel')],
  'consent-retention': [
    () => import('@/components/settings/consent-retention-panel'),
  ],
  privacy: [() => import('@/components/settings/privacy-panel')],
  'audit-log': [() => import('@/components/settings/audit-log-panel')],
  api: [() => import('@/components/settings/api-keys-settings')],
  'phone-system': [
    () => import('@/components/settings/phone-system/phone-system-panel'),
  ],
  'phone-extensions': [
    () => import('@/components/settings/phone-system/extensions-page'),
  ],
  'note-taker': [
    () => import('@/components/notetaker/notetaker-settings-panel'),
  ],
  ai: [() => import('@/components/agents/ai-agents-area')],
};

function preloadSection(section: SettingsSection) {
  if (section === 'overview') return;
  for (const load of PRELOADERS[section]) load().catch(() => {});
}

// The first few sections of the viewer's menu are warmed once per page
// load when the browser is idle.
const IDLE_PRELOAD_COUNT = 4;
let idlePreloaded = false;

function preloadOnIdle(sections: SettingsSection[]) {
  if (idlePreloaded) return () => {};
  idlePreloaded = true;
  const run = () => sections.forEach(preloadSection);
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(run, { timeout: 4000 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(run, 1500);
  return () => window.clearTimeout(id);
}

// `useSearchParams` opts this page out of static prerendering unless it
// sits under a Suspense boundary. Without one, the production build hits
// the "missing Suspense with CSR bailout" error and the whole page bails
// to client-side rendering — shipping a settings screen whose rail never
// wires up its click handlers. You land on the section the URL carried
// (the person's name in the top bar points at `?tab=profile`) and can't
// navigate away. Mirror the login/signup split: a thin wrapper supplies
// the boundary; the inner component reads the query string.
export default function SettingsPage() {
  return (
    <Suspense fallback={null}>
      <SettingsPageInner />
    </Suspense>
  );
}

function SettingsPageInner() {
  const searchParams = useSearchParams();
  const { profileLoading, accountRole, salesRestricted } = useAuth();
  const t = useTranslations('Settings');

  // The URL (`?tab=<section>`) is the single source of truth: the group
  // is derived from it, legacy ids resolve onto their new home, and a
  // section above the caller's role lands on the Overview.
  const role = profileLoading ? null : accountRole;
  const { section, agentTab } = resolveSettingsLocation(
    searchParams,
    role,
    salesRestricted
  );
  const groups = visibleCategories(role, salesRestricted);
  // The broadcast wizard sends people here to create a template and
  // leaves `?from=` so they can walk back (only a /broadcasts path counts).
  const backTo = safeBroadcastReturnPath(searchParams.get('from'));
  // A bank guest has one section (Workspaces): no menu to show. Nor
  // while the role loads: with no role yet, every personal section
  // looks openable, so a guest would see a menu and Overview flash by
  // and an admin's menu would grow under their pointer.
  const showMenu =
    !profileLoading && groups.flatMap((g) => g.sections).length > 1;

  // Warm the likely panels once the role is known.
  const idleSections = groups
    .flatMap((g) => g.sections)
    .filter((s) => s !== 'overview' && s !== section)
    .slice(0, IDLE_PRELOAD_COUNT);
  const idleKey = idleSections.join(',');
  useEffect(() => {
    if (profileLoading || !idleKey) return;
    return preloadOnIdle(idleKey.split(',') as SettingsSection[]);
  }, [profileLoading, idleKey]);

  // Switch tabs with the native History API, not `router.replace`.
  // Every panel is a client component that fetches its own data, so a
  // tab change needs nothing from the server — but `router.replace`
  // still makes an RSC round trip and only updates the URL once it
  // returns. Behind the Cloudflare tunnel that request can stall, and
  // the tabs then "do nothing at all" on every click. Next keeps
  // `useSearchParams` in sync with `history.replaceState`, so this
  // re-renders the new tab instantly with no request.
  const switchTab = (nextTab: string) => {
    const params = settingsParamsFor(searchParams.toString(), nextTab);
    window.history.replaceState(null, '', `/settings?${params.toString()}`);
  };

  // A new section starts at its top. The shell scrolls <main>, not the
  // window, and the menu stays put (sticky), so without this a section
  // opened from deep in a long one would open part-way down. Only when
  // the page is scrolled past its title: a banner above it (the push
  // offer) stays where it is.
  const topRef = useRef<HTMLDivElement>(null);
  const shownSection = useRef(section);
  useEffect(() => {
    if (shownSection.current === section) return;
    shownSection.current = section;
    const top = topRef.current;
    const scroller = top?.closest('main');
    if (
      top &&
      scroller &&
      top.getBoundingClientRect().top < scroller.getBoundingClientRect().top
    ) {
      top.scrollIntoView({ block: 'start' });
    }
  }, [section]);

  // Unsaved AI edits live in the AI Agents area and die with it, and an
  // in-app move (a tab here, a sidebar link) fires no beforeunload. So
  // every way out of the area asks first while it reports edits.
  const router = useRouter();
  const [aiDirty, setAiDirty] = useState(false);
  const [leaving, setLeaving] = useState<
    { tab: string } | { href: string } | null
  >(null);

  const go = (nextTab: string) => {
    if (aiDirty && leavesAiArea(searchParams.get('tab'), nextTab)) {
      setLeaving({ tab: nextTab });
      return;
    }
    switchTab(nextTab);
  };
  const confirmLeave = () => {
    const target = leaving;
    setLeaving(null);
    if (!target) return;
    if ('tab' in target) switchTab(target.tab);
    else router.push(target.href);
  };

  // Links anywhere on the page (sidebar, header, profile card). Capture
  // phase on the document runs before React's root listener, and Next's
  // <Link> skips navigating a click that is already defaultPrevented.
  // The Settings menu's own links (`data-settings-nav`) go through `go`,
  // which asks by itself.
  useEffect(() => {
    if (!aiDirty) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor =
        e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.hasAttribute('data-settings-nav')) return;
      if (anchor.hasAttribute('download')) return;
      const target = anchor.getAttribute('target');
      if (target && target !== '_self') return;
      const href = inAppLeaveTarget(
        anchor.getAttribute('href') ?? '',
        window.location.origin
      );
      if (!href) return;
      e.preventDefault();
      setLeaving({ href });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [aiDirty]);

  const panel: Record<SettingsSection, ReactNode> = {
    overview: <SettingsOverview groups={groups} onSelect={go} />,
    profile: (
      // Everyone opens Profile; the card shows itself only to someone an
      // admin allowed a personal WhatsApp number (or who still has one).
      <div className="space-y-6">
        <ProfileForm />
        <MyWhatsAppCard />
      </div>
    ),
    workspaces: <WorkspacesPanel />,
    security: <SecurityPanel />,
    appearance: <AppearancePanel />,
    notifications: <NotificationsSettings />,
    whatsapp: (
      // The Whapi channel (one of several since 060, with a switcher)
      // and the Meta Cloud API number. Routing between them is its own
      // sub-tab.
      <div className="space-y-6">
        <WhapiNumberPanels />
        <MetaChannelConfig />
        <MetaHealthCard />
        <SendProtectionCard />
      </div>
    ),
    numbers: <WhatsAppNumbers />,
    routing: <WhatsAppRouting onOpenAi={() => go(aiTabParam('auto-reply'))} />,
    costs: <WhatsAppCosts />,
    templates: <TemplateManager />,
    'deal-rooms': (
      <DealRoomsPanel onOpenConsent={() => go('consent-retention')} />
    ),
    'quick-replies': <QuickRepliesManager />,
    'chat-tags': <ChatTagsPanel />,
    fields: <CustomFieldsSettings />,
    'journey-bot': (
      <JourneyBotSettings onOpenTemplates={() => go('templates')} />
    ),
    'staff-alerts': <StaffAlertsPanel />,
    insights: <InsightsPanel />,
    deals: <DealsSettings />,
    'response-times': <ResponseTimesPanel />,
    'chat-assignment': <ChatAssignmentPanel />,
    workspace: <WorkspacePanel />,
    members: <MembersTab />,
    teams: <TeamsTab />,
    departments: <DepartmentsPanel />,
    'team-chat': <TeamChatSettings />,
    cases: <CasesSettingsPanel />,
    'case-desk': <CaseDeskPanel />,
    vault: <VaultPanel />,
    'consent-retention': <ConsentRetentionPanel />,
    privacy: <PrivacyPanel />,
    'audit-log': <AuditLogPanel />,
    api: <ApiKeysSettings />,
    'web-form': <WebFormPanel />,
    'server-monitor': <ServerMonitorPanel />,
    database: <DatabaseStatusPanel />,
    'phone-system': <PhoneSystemPanel />,
    'phone-extensions': <PhoneExtensionsPanel />,
    'note-taker': <NotetakerSettingsPanel />,
    ai: (
      <SettingsAiAgents
        agentTab={agentTab}
        onTabChange={(next) => go(aiTabParam(next))}
        onDirtyChange={setAiDirty}
      />
    ),
  };

  return (
    <div ref={topRef} className="scroll-mt-6">
      <div>
        {/* It points at the menu, which a bank guest does not get. */}
        {showMenu ? (
          <p className="text-muted-foreground mt-1 text-sm">{t('pageDesc')}</p>
        ) : null}
      </div>

      {/* Wide screens: the menu in a column of its own, sticky while the
          section scrolls (and scrolling itself when taller than the
          screen). Narrower: a bar naming the section opens it in a
          sheet. */}
      <div
        className={
          showMenu
            ? 'mt-6 xl:grid xl:grid-cols-[15rem_minmax(0,1fr)] xl:items-start xl:gap-8'
            : 'mt-6'
        }
      >
        {showMenu ? (
          <aside
            data-settings-scroll=""
            className="hidden xl:sticky xl:top-6 xl:block xl:max-h-[calc(100dvh-6.5rem)] xl:overflow-y-auto xl:pe-1 xl:pb-2"
          >
            <SettingsNav
              groups={groups}
              section={section}
              searchClassName="bg-background"
              onSelect={go}
              onPreload={preloadSection}
            />
          </aside>
        ) : null}
        <div className="min-w-0">
          {showMenu ? (
            <SettingsMenuButton
              groups={groups}
              section={section}
              onSelect={go}
              onPreload={preloadSection}
              className="mb-5 xl:hidden"
            />
          ) : null}
          {section === 'templates' && backTo ? (
            <Button
              variant="outline"
              size="sm"
              className="mb-4"
              nativeButton={false}
              render={<Link href={backTo} />}
            >
              <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
              {t('backToBroadcast')}
            </Button>
          ) : null}
          {profileLoading ? <PanelLoading /> : panel[section]}
        </div>
      </div>

      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(open) => {
          if (!open) setLeaving(null);
        }}
        title={t('leaveGuard.title')}
        description={t('leaveGuard.body')}
        cancelLabel={t('leaveGuard.stay')}
        confirmLabel={t('leaveGuard.leave')}
        onConfirm={confirmLeave}
        destructive
      />
    </div>
  );
}

/**
 * The AI Agents area as a Settings category (it was /agents). Its tab
 * is `?tab=ai-<tab>`; a bare `?tab=ai` lands on Overview once the AI is
 * configured, else Assistant (setup first).
 */
function SettingsAiAgents({
  agentTab,
  onTabChange,
  onDirtyChange,
}: {
  agentTab: string | null;
  onTabChange: (t: AgentTab) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { accountRole, accountId } = useAuth();
  const canEditAi = accountRole ? canEditSettings(accountRole) : false;
  // Decides the landing tab, per account.
  const [configured, setConfigured] = useState<{
    accountId: string | null;
    value: boolean;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let value = false;
      try {
        const res = await fetch('/api/ai/config');
        const data = await res.json().catch(() => ({}));
        value = Boolean(data?.configured);
      } catch {
        // Not configured, as far as the landing tab is concerned.
      }
      if (!cancelled) setConfigured({ accountId, value });
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  if (!configured || configured.accountId !== accountId) {
    return <PanelLoading />;
  }
  const tab = resolveAgentTab(agentTab, {
    configured: configured.value,
    canEditAi,
  });
  return (
    <AiAgentsArea
      tab={tab}
      onTabChange={onTabChange}
      onDirtyChange={onDirtyChange}
    />
  );
}
