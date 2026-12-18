import { isRestrictedPath } from '@/lib/auth/departments';
import {
  Activity,
  Brain,
  Briefcase,
  Building2,
  ContactRound,
  GitBranch,
  Headset,
  FileInput,
  Inbox,
  Landmark,
  LayoutDashboard,
  ListChecks,
  ListTodo,
  ListOrdered,
  MessageCircleQuestionMark,
  MessageSquare,
  MessagesSquare,
  Phone,
  Radio,
  Recycle,
  Route,
  Settings,
  Users,
  UsersRound,
  FolderKanban,
  Gauge,
  ClipboardCheck,
  Video,
  CalendarDays,
  Columns3,
  Workflow,
  Zap,
  type LucideIcon,
  AudioLines,
  UserCheck,
  UserSearch,
  Filter,
  Tags,
  Bot,
  Trophy,
  Timer,
  Sparkles,
  NotebookPen,
  FlaskConical,
} from 'lucide-react';

import {
  canManageReportAccess,
  hasMinRole,
  isBankGuest,
  type AccountRole,
} from '@/lib/auth/roles';
import type { ReportKey } from '@/lib/reports/access';
import { hasHrAccess } from '@/lib/hr/access';
import { hrInboxLinks } from '@/lib/hr/topic-ui';
import type { HrRoles } from '@/lib/hr/types';

/**
 * The sidebar's information architecture.
 *
 * Grouped by area of work, under small headings: first the staff's own
 * tools for working together, then the customer work in the order it
 * flows: the conversations, the customers and their deals, the cases
 * submitted to banks. After those come the higher roles' extra views:
 * Team for a team leader, then the admins' campaign, automation and
 * integration screens. Only Dashboard, the home row, sits above the
 * headings. A group is dropped when the role may open nothing in it, so
 * no role is shown a heading over nothing.
 */
export interface NavItem {
  href: string;
  /** Key in the `Sidebar` message namespace. */
  labelKey: string;
  icon: LucideIcon;
  /**
   * When true, the nav row renders a small "Beta" chip after the label.
   * Purely informational — doesn't affect routing or access.
   */
  beta?: boolean;
  /**
   * Minimum role that may see this destination. Omitted means everyone
   * in the account. This hides the row; the route itself is guarded
   * server-side by its own layout (components/auth/admin-only-layout),
   * because a hidden link is not access control.
   */
  minRole?: AccountRole;
  /**
   * A per-person report (migration 255): shown to the roles that hold it
   * without a grant (the owner, `canManageReportAccess`) and to anyone the
   * owner granted it (`ctx.reportKeys`, from `report_my_access()`).
   * `minRole` is not read. The page keeps its own server-side guard.
   */
  report?: ReportKey;
  /**
   * Shown to a bank guest (migrations 082/083) as well. Every other row
   * is the account's own people's only: a guest sees nothing of the
   * inbox, contacts, deals or settings, and the dashboard shell keeps a
   * guest on /chat whatever links exist. Reserved for the team-chat row.
   */
  guestVisible?: boolean;
  /**
   * Shown only where the phone system is in use (module 015): the person
   * has an extension, or the workspace has one (`callsSidebar`, the rule
   * the chat sidebar's CALLS rows follow). Until the sidebar knows, the
   * row is hidden, as a gated row is while the role loads.
   */
  needsPbx?: boolean;
  /**
   * Shown only while the workspace has the second brain switched on
   * (migration 194, Settings → Cases). Hidden until the sidebar knows,
   * like `needsPbx`; the API answers 403 `brain_disabled` either way.
   */
  needsBrain?: boolean;
  /**
   * Also shown, below `minRole`, to a person allowed to review every
   * call (`profiles.may_review_all_calls`, migration 198; `ctx.callReviewer`).
   * Only the minRole check is waived: `needsPbx` and a restricted
   * department still hide the row.
   */
  callReviewerVisible?: boolean;
  /**
   * Also shown, below `minRole`, to anyone with an HR role
   * (`hasHrAccess(ctx.hrRoles)`, migration 200): Agent reviews (403),
   * which HR views. Only the minRole check is waived; the route's layout
   * is the server-side guard.
   */
  hrAlsoVisible?: boolean;
  /**
   * An HR screen (migration 200): shown to owners and admins, and to
   * the HR roles (`hr_my_roles()`, `ctx.hrRoles`) the gate names, see
   * {@link hrGateOpen}. `minRole` is not read. The HR screens are not a
   * sales area, so a restricted department (HR people are one) keeps
   * them; each route's HrAccessLayout is the server-side guard.
   */
  hr?: HrNavGate;
  /**
   * The route's own layout guards it on the server (one of the
   * `*OnlyLayout` gates in components/auth/admin-only-layout), so the
   * row is not the only thing keeping people out.
   */
  guarded?: boolean;
  /**
   * Other routes that light this row as well. The Mine / Team switch
   * moved /team-inbox and /team-contacts out of the sidebar, so their
   * parent rows stay highlighted on them. Matched like `href`.
   */
  alsoActiveFor?: string[];
}

/** What the sidebar knows beyond the role. */
export interface NavContext {
  /** A restricted department (192): sales-area rows are hidden. */
  salesRestricted?: boolean;
  /** This person can use the phone system (`callsSidebar(…).visible`). */
  pbx?: boolean;
  /** The workspace has the second brain on (`settings.brainEnabled`). */
  brain?: boolean;
  /** Allowed to review every call (migration 198, `reviewsAllCalls`). */
  callReviewer?: boolean;
  /** The person's HR roles (migration 200); null/absent: none known. */
  hrRoles?: HrRoles | null;
  /** Reports the owner granted this person (migration 255). */
  reportKeys?: readonly ReportKey[];
}

/**
 * Which HR roles open an HR row: `recruiter` / `dept` a role in that
 * inbox, `any` either, `hireFast` / `automatedMessages` what
 * `hrInboxLinks` offers (the pages' own rule).
 */
export type HrNavGate =
  'recruiter' | 'dept' | 'any' | 'hireFast' | 'automatedMessages';

/** Does `roles` open an HR row gated by `gate`? (Admins: always.) */
export function hrGateOpen(gate: HrNavGate, roles: HrRoles | null): boolean {
  if (!roles) return false;
  switch (gate) {
    case 'recruiter':
      return roles.admin || roles.recruiter !== null;
    case 'dept':
      return roles.admin || roles.dept !== null;
    case 'any':
      return hasHrAccess(roles);
    case 'hireFast':
    case 'automatedMessages':
      return hrInboxLinks(roles)[gate];
  }
}

export interface NavGroup {
  id:
    | 'main'
    | 'conversations'
    | 'groups'
    | 'customers'
    | 'submissions'
    | 'collaboration'
    | 'reports'
    | 'team'
    | 'automation'
    | 'integrations';
  /** Heading key in the `Sidebar` namespace; null renders no heading. */
  labelKey: string | null;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'main',
    labelKey: null,
    items: [
      // Notifications are the top bar's bell (NotificationBell), not a row
      // here; the full list page stays as its "View all".
      { href: '/dashboard', labelKey: 'dashboard', icon: LayoutDashboard },
      // My worklist (029c): read-only ranked list, open to every staff role.
      { href: '/worklist', labelKey: 'worklist', icon: ListOrdered },
      // Case questions (429): what the withdrawal and follow-up agents ask me.
      {
        href: '/withdrawals',
        labelKey: 'caseQuestions',
        icon: MessageCircleQuestionMark,
      },
      // A person's own Team-activity figures against the send limits,
      // their blocked sends and unlock requests (migration 205). Sits
      // beside the worklist: it is the agent's own daily page. The
      // route's layout is the agent+ guard; the report route answers
      // 403 while switched off.
      {
        href: '/my-activity',
        labelKey: 'myActivity',
        icon: UserCheck,
        minRole: 'agent',
        guarded: true,
      },
      // Agent work (428): what agents propose for a person to approve.
      // Agent and up (the route's AgentOnlyLayout); which proposals come
      // back is RLS's call, the Team tab is team leader and up.
      {
        href: '/agent-work',
        labelKey: 'agentWork',
        icon: ListTodo,
        minRole: 'agent',
        guarded: true,
      },
    ],
  },
  {
    id: 'collaboration',
    labelKey: 'groups.collaboration',
    items: [
      // Team chat (migration 087): the one row a bank guest sees too.
      {
        href: '/chat',
        labelKey: 'chat',
        icon: MessagesSquare,
        guestVisible: true,
      },
      // Video meetings (migration 106): every staff role, never a bank
      // guest; the route's layout turns a guest away on the server, and
      // which meetings come back is RLS's call (`meeting_can_view`).
      { href: '/meetings', labelKey: 'meetings', icon: Video, guarded: true },
      // The meeting note taker (migration 359): every staff role, never a
      // bank guest (the route's StaffOnlyLayout); which sessions come back
      // is RLS's call (the sender's own; owners/admins every one).
      {
        href: '/meeting-notes',
        labelKey: 'meetingNotes',
        icon: NotebookPen,
        guarded: true,
      },
      {
        href: '/calendar',
        labelKey: 'calendar',
        icon: CalendarDays,
        guarded: true,
      },
    ],
  },
  {
    id: 'conversations',
    labelKey: 'groups.conversations',
    items: [
      // Also lit on /team-inbox: the Mine / Team switch on the screen
      // replaced the separate sidebar row.
      {
        href: '/inbox',
        labelKey: 'inbox',
        icon: MessageSquare,
        alsoActiveFor: ['/team-inbox'],
      },
      // Missed calls and the call log (module 015). Staff only: the
      // route's layout turns a bank guest away; which calls come back is
      // RLS's call (`pbx_can_view_call`).
      {
        href: '/calls',
        labelKey: 'calls',
        icon: Phone,
        needsPbx: true,
        guarded: true,
      },
    ],
  },
  // The two kinds of WhatsApp group side by side: work groups on the
  // Whapi / OpenWA numbers, and the submission groups (one per case).
  {
    id: 'groups',
    labelKey: 'groups.whatsappGroups',
    items: [
      // WhatsApp groups on the Whapi numbers (migration 114): every staff
      // role, never a bank guest; the route's layout turns a guest away,
      // and which groups come back is RLS's call
      // (whatsapp_group_visible_ids).
      {
        href: '/groups',
        labelKey: 'whatsappGroups',
        icon: UsersRound,
        guarded: true,
      },
      // Several groups side by side, live and read-only (never marks
      // read). Same guards and visibility as /groups.
      {
        href: '/group-wall',
        labelKey: 'groupWall',
        icon: Columns3,
        guarded: true,
      },
      // Submission groups (module 018a): one WhatsApp group per submitted
      // case. Agent and up (the route's AgentOnlyLayout); which groups
      // come back is the access list's call, server-side.
      {
        href: '/submission-groups',
        labelKey: 'submissionGroups',
        icon: FolderKanban,
        minRole: 'agent',
        guarded: true,
      },
    ],
  },
  {
    id: 'customers',
    labelKey: 'groups.customers',
    items: [
      {
        href: '/contacts',
        labelKey: 'contacts',
        icon: Users,
        alsoActiveFor: ['/team-contacts'],
      },
      // Everyone's: each member works their own deals, a team leader
      // their team's too, an admin all of them. Which deals come back
      // is RLS's call (migration 080, `can_view_deal`).
      { href: '/pipelines', labelKey: 'pipelines', icon: GitBranch },
      // The journey bot's files (module 016): advisors act on them, so
      // agents and up; the route's layout enforces it server-side.
      {
        href: '/journeys',
        labelKey: 'journeys',
        icon: Route,
        minRole: 'agent',
        guarded: true,
      },
    ],
  },
  {
    id: 'submissions',
    labelKey: 'groups.submissions',
    items: [
      // Cases (module 019): the coordinator inbox over submission cases.
      // Agent and up (the route's AgentOnlyLayout); which cases come back
      // is Postgres's call (`case_inbox`, case_role).
      {
        href: '/cases',
        labelKey: 'cases',
        icon: Briefcase,
        minRole: 'agent',
        guarded: true,
      },
      // Case desk (migration 220): staff uploads, the sorting queue and
      // case numbers. Agent and up (the route's AgentOnlyLayout); who
      // sorts which queue is Postgres's call (bank holders, leaders up).
      {
        href: '/desk',
        labelKey: 'desk',
        icon: FileInput,
        minRole: 'agent',
        guarded: true,
      },
      // Declined recycling (migration 251): team leader and up (the
      // route's TeamLeaderOnlyLayout); contacts RLS decides the rows.
      {
        href: '/recycle',
        labelKey: 'recycle',
        icon: Recycle,
        minRole: 'team_leader',
        guarded: true,
      },
      // Partner banks (module 019): agent and up, like Cases.
      {
        href: '/banks',
        labelKey: 'banks',
        icon: Landmark,
        minRole: 'agent',
        guarded: true,
      },
      // Second brain search (package 022e, migration 194): agent and up,
      // only while the workspace has it switched on.
      {
        href: '/brain',
        labelKey: 'brain',
        icon: Brain,
        minRole: 'agent',
        guarded: true,
        needsBrain: true,
      },
      // The second brain's Daily digest: the same gate as /brain.
      {
        href: '/digest',
        labelKey: 'digest',
        icon: ListChecks,
        minRole: 'agent',
        guarded: true,
        needsBrain: true,
      },
    ],
  },
  // REPORTS SLOT. Another track adds the report screens here: push
  // NavItems onto this group's `items` and nothing else needs to change.
  // While `items` is empty the group renders nothing (`visibleNavGroups`
  // drops any group the role may open nothing in, so no heading is shown
  // over an empty list). The heading text already exists as
  // `Sidebar.groups.reports`. nav-items.test.ts covers both states.
  {
    id: 'reports',
    labelKey: 'groups.reports',
    items: [
      {
        href: '/reports/funnel',
        labelKey: 'funnelReport',
        icon: Filter,
        minRole: 'admin',
        guarded: true,
      },
      // Each person's outcomes, activity as context (migration 419).
      {
        href: '/reports/agent-results',
        labelKey: 'agentResults',
        icon: Trophy,
        minRole: 'admin',
        guarded: true,
      },
      // Each person's call scores and customers' mood, from the saved
      // call analyses (migration 459).
      {
        href: '/reports/call-quality',
        labelKey: 'callQuality',
        icon: Gauge,
        minRole: 'admin',
        guarded: true,
      },
      // Cases by tracker status, submission to approval, stuck cases
      // per coordinator (migration 445).
      {
        href: '/reports/submissions',
        labelKey: 'submissionsReport',
        icon: Timer,
        minRole: 'admin',
        guarded: true,
      },
      // Every Assistant proposal and action (assist_audit, migration 120).
      {
        href: '/reports/agent-activity',
        labelKey: 'agentActivity',
        icon: Bot,
        minRole: 'admin',
        guarded: true,
      },
      // Ask the workspace Copilot (copilot/, docs/copilot.md): reads the
      // public API with an account-wide key, so owners and admins only.
      {
        href: '/reports/copilot',
        labelKey: 'copilot',
        icon: Sparkles,
        minRole: 'admin',
        guarded: true,
      },
      // The call analysis trial at Together AI (migration 448): customers'
      // calls and the workspace's credit, so owners and admins only.
      {
        href: '/reports/call-trial',
        labelKey: 'callTrial',
        icon: FlaskConical,
        minRole: 'admin',
        guarded: true,
      },
      {
        href: '/reports/tags',
        labelKey: 'chatTagReport',
        icon: Tags,
        report: 'chat_tags',
        guarded: true,
      },
    ],
  },
  {
    id: 'team',
    labelKey: 'groups.team',
    items: [
      // The recorded calls of the people a leader leads (an admin:
      // everyone's), to listen back by person. The route's layout is the
      // team_leader+ guard; which calls come back is RLS's call
      // (pbx_can_view_call) narrowed to the caller's people.
      {
        href: '/calls/recordings',
        labelKey: 'teamRecordings',
        icon: AudioLines,
        minRole: 'team_leader',
        callReviewerVisible: true,
        needsPbx: true,
        guarded: true,
      },
      // Who is online right now, their open chats and waiting customers
      // (migration 238). The route's layout is the team_leader+ guard;
      // live_team_view() scopes a leader to the teams they lead.
      {
        href: '/live',
        labelKey: 'liveView',
        icon: Gauge,
        minRole: 'team_leader',
        guarded: true,
      },
      // A new agent's first 30 days: their team leader reviews three of
      // their calls or chats; HR, admins and owners read the reviews
      // (migration 403). The layout is the guard; RLS decides the rows.
      {
        href: '/agent-reviews',
        labelKey: 'agentReviews',
        icon: ClipboardCheck,
        minRole: 'team_leader',
        hrAlsoVisible: true,
        guarded: true,
      },
      // Who starts chats and how many get an answer, against the limits
      // that keep a Whapi number from being restricted (migration 068).
      // A team leader sees their own team's (migration 074).
      {
        href: '/team-activity',
        labelKey: 'teamActivity',
        icon: Activity,
        minRole: 'team_leader',
        guarded: true,
      },
      // HR (migrations 192, 200): one row for the whole HR area. The
      // tabs inside (components/hr/hr-tabs.tsx, `HR_TABS` in lib/hr/tabs.ts) carry the
      // individual screens, each gated as before by hrGateOpen. Owners
      // and admins see it; an HR team member when any HR role opens a
      // tab (`hr: 'any'`). /hr/layout.tsx's HrAccessLayout is the
      // server-side guard, and the old /hr/* URLs keep working.
      {
        href: '/hr',
        labelKey: 'hr',
        icon: UserSearch,
        hr: 'any',
        guarded: true,
      },
    ],
  },
  // Workspace configuration from here down: these shape how the whole
  // account operates, so they are admin+ only.
  {
    id: 'automation',
    labelKey: 'groups.automation',
    items: [
      {
        href: '/broadcasts',
        labelKey: 'broadcasts',
        icon: Radio,
        minRole: 'admin',
        guarded: true,
      },
      {
        href: '/automations',
        labelKey: 'automations',
        icon: Zap,
        minRole: 'admin',
        guarded: true,
      },
      {
        href: '/flows',
        labelKey: 'flows',
        icon: Workflow,
        beta: true,
        minRole: 'admin',
        guarded: true,
      },
    ],
  },
  {
    id: 'integrations',
    labelKey: 'groups.integrations',
    items: [
      // Customers synced from the Compass ERP (migration 056) — ERP PII,
      // admin+ like its RLS.
      {
        href: '/compass',
        labelKey: 'compass',
        icon: Building2,
        minRole: 'admin',
        guarded: true,
      },
      // Contacts the OpenDesk sales app marked Interested (migration
      // 139) — sales-app PII, admin+ like its RLS.
      {
        href: '/opendesk',
        labelKey: 'opendesk',
        icon: Headset,
        minRole: 'admin',
        guarded: true,
      },
    ],
  },
];

/**
 * The team leader's wider views of Inbox and Contacts. They are no
 * longer sidebar rows: the Mine / Team switch at the top of each screen
 * (components/layout/team-view-switch.tsx) links to them, shown by the
 * very same predicate the rows used ({@link isNavItemVisible}: team
 * leader and up, admins included, and /team-contacts hidden from a
 * restricted department). The routes keep working as plain links, and
 * each is guarded by its own layout. What each returns is RLS's call.
 */
export const TEAM_VIEW_ITEMS: Record<'inbox' | 'contacts', NavItem> = {
  inbox: {
    href: '/team-inbox',
    labelKey: 'teamInbox',
    icon: Inbox,
    minRole: 'team_leader',
    guarded: true,
  },
  contacts: {
    href: '/team-contacts',
    labelKey: 'teamContacts',
    icon: ContactRound,
    minRole: 'team_leader',
    guarded: true,
  },
};

/** Does this person get the Mine / Team switch on `screen`? */
export function canUseTeamView(
  screen: 'inbox' | 'contacts',
  role: AccountRole | null,
  ctx: NavContext = {}
): boolean {
  return isNavItemVisible(TEAM_VIEW_ITEMS[screen], role, ctx);
}

/**
 * Settings is not a sidebar row: at the foot of a list that scrolls it
 * was hard to reach (2026-12-15). It opens from a gear of its own
 * (settings-link.tsx) in the top bar and on the profile card at the foot
 * of the sidebar. The Ctrl+K bar still lists it after the sidebar's rows.
 */
export const SETTINGS_NAV_ITEM: NavItem = {
  href: '/settings',
  labelKey: 'settings',
  icon: Settings,
};

/**
 * The groups `role` may see, each cut down to the items it may open; a
 * group left empty is dropped. Pass null while the profile is loading:
 * that fails CLOSED to the ungated items, because showing an admin-only
 * row for a moment and yanking it away both leaks the surface and
 * reflows the sidebar. The routes are independently guarded
 * server-side, so this is presentation, not the security boundary.
 */
export function visibleNavGroups(
  role: AccountRole | null,
  ctx: NavContext = {},
  groups: NavGroup[] = NAV_GROUPS
): NavGroup[] {
  return groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => isNavItemVisible(item, role, ctx)),
    }))
    .filter((group) => group.items.length > 0);
}

/** The rows of `items` this person may see (restricted departments lose sales areas). */
export function visibleNavItems<T extends { href: string }>(
  items: readonly T[],
  { salesRestricted }: { salesRestricted: boolean }
): T[] {
  return items.filter(
    (item) => !(salesRestricted && isRestrictedPath(item.href))
  );
}

/**
 * May `role` see `item`? A bank guest sees only `guestVisible` rows;
 * staff are gated by `minRole` (none = every staff member), and a
 * `needsPbx` row by `ctx.pbx`; a `callReviewerVisible` row passes its
 * `minRole` for a call reviewer (`ctx.callReviewer`); an `hr` row is
 * for admins and the HR roles its gate names (`ctx.hrRoles`). Null (the
 * profile still loading) shows the ungated rows, as above.
 */
export function isNavItemVisible(
  item: NavItem,
  role: AccountRole | null,
  ctx: NavContext = {}
): boolean {
  if (isBankGuest(role)) return !!item.guestVisible;
  if (ctx.salesRestricted && isRestrictedPath(item.href)) return false;
  if (item.needsPbx && !(role && ctx.pbx)) return false;
  if (item.needsBrain && !(role && ctx.brain)) return false;
  if (item.callReviewerVisible && role && ctx.callReviewer) return true;
  if (item.hrAlsoVisible && role && ctx.hrRoles && hasHrAccess(ctx.hrRoles))
    return true;
  if (item.report)
    return (
      !!role &&
      (canManageReportAccess(role) ||
        (ctx.reportKeys ?? []).includes(item.report))
    );
  if (item.hr)
    return (
      !!role &&
      (hasMinRole(role, 'admin') || hrGateOpen(item.hr, ctx.hrRoles ?? null))
    );
  return !item.minRole || (!!role && hasMinRole(role, item.minRole));
}

/**
 * Does `pathname` belong to `href`'s row? Sub-pages light their parent
 * (/broadcasts/123 → Broadcasts) — matched on a whole path segment, so
 * /team-inbox never lights Inbox — except the dashboard, which lights
 * only on itself.
 */
export function isNavItemActive(href: string, pathname: string): boolean {
  if (pathname === href) return true;
  return href !== '/dashboard' && pathname.startsWith(`${href}/`);
}

/** Is `item`'s row lit on `pathname`? (Its own route, or an `alsoActiveFor` one.) */
export function isNavRowActive(item: NavItem, pathname: string): boolean {
  return [item.href, ...(item.alsoActiveFor ?? [])].some((href) =>
    isNavItemActive(href, pathname)
  );
}

/**
 * The `<Link prefetch>` of every navigation row (the sidebar, the phone's
 * bottom bar, the HR tabs, the Mine / Team switch).
 *
 * Every screen is dynamic: the language became per person (migration
 * 259), so i18n/request.ts reads a cookie and nothing is prerendered any
 * more, /inbox, /contacts and /dashboard included. For a dynamic route
 * `auto` prefetches only down to the dashboard's loading boundary and the
 * click still waits out the RSC round trip (~0.4–0.7 s through the
 * tunnel). `true` prefetches it fully and the router holds it for
 * `staleTimes.static` (next.config.ts), a guard's answer included; the
 * rows are rendered only for a role that may open them, and RLS is what
 * keeps the data from a demoted user.
 */
export const NAV_PREFETCH = true;
