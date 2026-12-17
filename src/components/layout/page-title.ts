/**
 * The top bar's title for a dashboard path: a key in the `Header`
 * message namespace.
 *
 * Matched on whole path segments, longest route first, so /team-inbox
 * is never "Inbox", /calls is never the dashboard and /contacts/<id>
 * (the customer page) is not the contacts list. A path no route claims
 * falls back to the dashboard's title.
 */
const ROUTE_TITLES: ReadonlyArray<readonly [string, string]> = [
  ['/dashboard', 'dashboard'],
  ['/worklist', 'worklist'],
  ['/withdrawals', 'caseQuestions'],
  ['/notifications', 'notifications'],
  ['/inbox', 'inbox'],
  ['/team-inbox', 'teamInbox'],
  // The HR screens (migration 200), one route each.
  ['/hr', 'hr'],
  // The old single HR inbox's URL, which only redirects.
  ['/hr-inbox', 'hr'],
  ['/hr/recruiter', 'hrRecruiter'],
  ['/hr/department', 'hrDepartment'],
  ['/hr/unsorted', 'hrUnsorted'],
  ['/hr/tasks', 'hrTasks'],
  ['/hr/rules', 'hrRules'],
  ['/hr/hire-fast', 'hrHireFast'],
  ['/hr/automated-messages', 'hrAutomatedMessages'],
  ['/calls', 'calls'],
  ['/calls/recordings', 'teamRecordings'],
  ['/groups', 'whatsappGroups'],
  // /groups/<id>: one group's page.
  ['/groups/*', 'whatsappGroup'],
  ['/group-wall', 'groupWall'],
  ['/submission-groups', 'submissionGroups'],
  // /submission-groups/<id>: one submission's group.
  ['/submission-groups/*', 'submissionGroup'],
  ['/cases', 'cases'],
  ['/desk', 'desk'],
  ['/recycle', 'recycle'],
  ['/banks', 'banks'],
  ['/brain', 'brain'],
  ['/digest', 'digest'],
  // /banks/<id>: one bank's internal space.
  ['/banks/*', 'bank'],
  ['/chat', 'chat'],
  ['/meetings', 'meetings'],
  ['/meeting-notes', 'meetingNotes'],
  ['/calendar', 'calendar'],
  ['/contacts', 'contacts'],
  // /contacts/<id>: one customer's page.
  ['/contacts/*', 'customer'],
  ['/team-contacts', 'teamContacts'],
  ['/pipelines', 'pipelines'],
  ['/journeys', 'journeys'],
  ['/live', 'liveView'],
  ['/agent-reviews', 'agentReviews'],
  ['/team-activity', 'teamActivity'],
  ['/my-activity', 'myActivity'],
  ['/agent-work', 'agentWork'],
  // Reports (migrations 254-255): the landing and each report.
  ['/reports', 'reports'],
  ['/reports/tags', 'chatTagReport'],
  ['/reports/funnel', 'funnelReport'],
  ['/reports/agent-activity', 'agentActivity'],
  ['/reports/copilot', 'copilot'],
  ['/reports/call-trial', 'callTrial'],
  ['/broadcasts', 'broadcasts'],
  ['/automations', 'automations'],
  ['/flows', 'flows'],
  ['/compass', 'compass'],
  ['/opendesk', 'opendesk'],
  ['/settings', 'settings'],
  // AI agents moved into Settings; /agents only redirects there.
  ['/agents', 'settings'],
];

/** Every `Header` key `pageTitleKey` can return (for the catalogue test). */
export const PAGE_TITLE_KEYS: readonly string[] = [
  ...new Set(ROUTE_TITLES.map(([, key]) => key)),
];

function segments(path: string): string[] {
  return path.split(/[?#]/)[0].split('/').filter(Boolean);
}

/** Does `route` (a `*` segment matches any one segment) cover `path`? */
function covers(route: string[], path: string[]): boolean {
  return (
    route.length <= path.length &&
    route.every((seg, i) => seg === '*' || seg === path[i])
  );
}

export function pageTitleKey(pathname: string | null | undefined): string {
  const path = segments(pathname ?? '');
  let best: { key: string; depth: number } | null = null;
  for (const [route, key] of ROUTE_TITLES) {
    const r = segments(route);
    if (covers(r, path) && (!best || r.length > best.depth))
      best = { key, depth: r.length };
  }
  return best?.key ?? 'dashboard';
}
