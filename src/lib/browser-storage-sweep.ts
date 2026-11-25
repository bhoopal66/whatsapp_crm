// localStorage is shared by every login on a browser (sessionStorage by
// every login in the tab), so anything a person keeps there about
// customers is removed on sign-out and on a user change (`use-auth.tsx`),
// like `session-cache.ts`.

/** Team-chat composer drafts: `wacrm.chat.draft.<userId>.<channelId>…`. */
export const DRAFT_KEY_PREFIX = 'wacrm.chat.draft.';

/** Keypad recent dials: `pbx:recent-dials:<accountId>:<userId>`. */
export const RECENT_DIALS_KEY_PREFIX = 'pbx:recent-dials';

export const recentDialsKey = (
  accountId: string | null | undefined,
  userId: string | null | undefined
): string =>
  `${RECENT_DIALS_KEY_PREFIX}:${accountId ?? 'none'}:${userId ?? 'none'}`;

/**
 * A draft left for a chat's composer (customer name), the audience handed
 * to a campaign or the recycle list, the meeting to rejoin, and a person's
 * own meeting background. Spelled out, so this file (on every page) pulls
 * in none of theirs; the test holds them equal.
 */
export const SWEPT_KEYS = [
  'wacrm:composer-prefill:',
  'taamul.broadcast.audienceHandoff',
  'recycle.audience.v1',
  'meetings:rejoin',
  'meetings:background',
] as const;

const PREFIXES = [DRAFT_KEY_PREFIX, RECENT_DIALS_KEY_PREFIX, ...SWEPT_KEYS];

/**
 * What one workspace handed over to a screen of the same tab: a composer
 * prefill, the campaign and recycle audiences. They name that workspace's
 * customers, so a workspace switch removes them (team-chat drafts, keyed
 * per user, stay).
 */
export const WORKSPACE_HANDOFF_KEYS = [
  'wacrm:composer-prefill:',
  'taamul.broadcast.audienceHandoff',
  'recycle.audience.v1',
] as const;

type SweepableStorage = Pick<Storage, 'length' | 'key' | 'removeItem'>;

function removeByPrefix(
  storage: SweepableStorage,
  prefixes: readonly string[]
): void {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && prefixes.some((p) => k.startsWith(p))) doomed.push(k);
    }
    for (const k of doomed) storage.removeItem(k);
  } catch {
    // storage blocked or full: nothing to remove
  }
}

/**
 * Remove every per-user key, including the un-keyed ones older builds
 * wrote (prefix match). Never throws: storage can be blocked.
 */
export function sweepPerUserBrowserStorage(storage: SweepableStorage): void {
  removeByPrefix(storage, PREFIXES);
}

/** The narrower sweep of a workspace switch. Never throws. */
export function sweepWorkspaceHandoffs(storage: SweepableStorage): void {
  removeByPrefix(storage, WORKSPACE_HANDOFF_KEYS);
}
