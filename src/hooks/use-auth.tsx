"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { createClient } from "@/lib/supabase/client";
import type { User } from "@supabase/supabase-js";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { DEFAULT_CURRENCY } from "@/lib/currency";
import { installWorkspaceHeader } from "@/lib/auth/workspace-header";
import {
  canEditSettings as canEditSettingsFor,
  canManageMembers as canManageMembersFor,
  canSendMessages as canSendMessagesFor,
  hasMinRole,
  isAccountRole,
  isBankGuest as isBankGuestRole,
  type AccountRole,
} from "@/lib/auth/roles";
import { pickActiveProfile } from "@/lib/auth/active-profile";
import { listenForExplicitSignOut } from "@/lib/auth/explicit-sign-out";
import {
  compareProfile,
  profileCheckDue,
  watchedActiveRow,
  type ProfileNotice,
} from "@/lib/auth/profile-watch";
import {
  forgetRefreshFailure,
  recheckDelayMs,
  retryAction,
  statusFromAnswer,
  statusFromEvent,
  type SessionStatus,
} from "@/lib/auth/session-state";
import { signOutThisDevice } from "@/lib/auth/sign-out";
import {
  fallbackWorkspace,
  parseMyWorkspaces,
  workspaceEntryPath,
  workspaceHomePath,
  type Workspace,
} from "@/lib/auth/my-workspaces";
import {
  DEFAULT_DEPARTMENT,
  isSalesRestricted,
  toDepartment,
  type Department,
} from "@/lib/auth/departments";
import { clearClientCache } from "@/lib/client-cache";
import {
  sweepPerUserBrowserStorage,
  sweepWorkspaceHandoffs,
} from "@/lib/browser-storage-sweep";
import {
  isLeavingSession,
  leaveSession,
  noteSessionUser,
  shouldReloadOnPageShow,
} from "@/lib/session-cache";
import {
  releasePushOnSessionChange,
  signOutReleasingPush,
} from "@/lib/push/sign-out";
import { isMissingFunction } from "@/lib/team-activity/db-errors";
import { isLocale, syncLocaleCookie, type Locale } from "@/i18n/locales";

interface Profile {
  id: string;
  full_name: string | null;
  email: string;
  avatar_url: string | null;
  role: string | null;
  /**
   * Opted-in beta feature keys for this account. No current feature
   * reads this — Flows was the last user and went to soft-GA in PR
   * #134 — but the column survives for future beta gates.
   */
  beta_features: string[];
  account_id: string | null;
  account_role: AccountRole | null;
  /** Migration 192. */
  department: Department;
  /** `department_restricted()` for this person; owners/admins never. */
  sales_restricted: boolean;
  /** Migration 198: allowed to review every call; false before 198. */
  may_review_all_calls: boolean;
  /**
   * Migration 259: the interface language this person chose; null = the
   * workspace default (also before 259).
   */
  preferred_language: Locale | null;
}

interface AccountSummary {
  id: string;
  name: string;
  /** Default deal currency (ISO-4217). NOT NULL DEFAULT 'USD' in the
   *  DB (migration 021); narrowed to DEFAULT_CURRENCY when absent. */
  default_currency: string;
}

/**
 * Whether we managed to establish what this user may do.
 *
 * `unlinked` and `error` are the states worth surfacing: every RLS
 * policy checks `is_account_member(account_id, …)` and every `useCan`
 * gate returns false without a role, so in both the app silently
 * becomes read-only — the whole UI renders, and nothing saves. That is
 * indistinguishable from a bug unless we say so (issue #471).
 */
export type AccountStatus =
  /** Profile row still in flight. */
  | "loading"
  /** Account + role resolved; normal operation. */
  | "ready"
  /** Signed in, but no profile row / no account / no role on it. */
  | "unlinked"
  /** The profile lookup itself failed after retrying. */
  | "error";

interface AuthContextValue {
  user: User | null;
  profile: Profile | null;
  /**
   * Session-level loading. Flips to false as soon as we know whether
   * a user is signed in, *without* waiting for the profile row. Use
   * this for chrome (sidebar / header) that can render with just the
   * user object.
   */
  loading: boolean;
  /**
   * Profile-row loading. Stays true until `fetchProfile` settles
   * (success, missing row, or error). Code that branches on
   * `profile.beta_features` MUST gate on this — otherwise it sees the
   * `{ loading: false, profile: null }` window during initial load
   * and may take the "not opted in" branch incorrectly.
   */
  profileLoading: boolean;
  /**
   * End this device's session and go to /login. A refused sign-out says
   * so and leaves the person where they are. Signing out everywhere is
   * Settings' own button (`sessions-card.tsx`).
   */
  signOut: () => Promise<void>;
  /**
   * Still `loading` after 3 s: whether anyone is signed in is not known
   * (a refresh that failed or has not come back). Never a sign-out.
   */
  sessionStalled: boolean;
  /** Ask again now. */
  retrySession: () => void;
  /** `signOut()` is under way: it does the navigation to /login itself. */
  signingOut: boolean;
  /** Re-fetch the current user's profile row — call after a save from
   *  the settings form so header/sidebar reflect the change without a
   *  full page reload. */
  refreshProfile: () => Promise<void>;
  /**
   * The workspace this tab shows is no longer the one the person works
   * in (switched elsewhere), or was deactivated for them. Null otherwise.
   * Shown by `<ProfileNoticeBar />`; nothing reloads by itself, because
   * nobody here knows about text typed and not yet sent.
   */
  profileNotice: ProfileNotice | null;
  /** The bar's button: load this tab again, where the person now works. */
  followProfileNotice: () => void;
  /** Hide the bar until the next check finds the same. */
  dismissProfileNotice: () => void;

  // ----------------------------------------------------------
  // Account-scoped context (added by the account-sharing series)
  //
  // All of these are nullable until `profileLoading` is false.
  // After the profile resolves they're guaranteed to be set,
  // because migration 017 made `account_id` / `account_role`
  // NOT NULL on `profiles`.
  // ----------------------------------------------------------

  /**
   * Outcome of resolving this user's account + role. Anything other
   * than `ready` means writes will be rejected — render
   * `<AccountAccessAlert />` (already mounted in the dashboard shell)
   * rather than letting the user discover it one failed save at a time.
   */
  accountStatus: AccountStatus;
  /** Underlying message when `accountStatus` is 'error' / 'unlinked'. */
  accountStatusDetail: string | null;
  /** Account id the current user belongs to. Null while loading. */
  accountId: string | null;
  /** Role within that account. Null while loading. */
  accountRole: AccountRole | null;
  /** Department (migration 192); 'sales' before 192 or while loading. */
  department: Department;
  /** True if this person's department is restricted: no sales areas. */
  salesRestricted: boolean;
  /**
   * An owner or admin allowed this person to review every call
   * (`profiles.may_review_all_calls`, migration 198): the Calls screen,
   * Team recordings and the Call report treat them as an admin. False
   * before 198, while loading and for a bank guest. Owners and admins
   * see every call anyway; RLS and the routes decide the rows.
   */
  reviewsAllCalls: boolean;
  /** Lightweight account meta — id + name + default_currency. Null while loading. */
  account: AccountSummary | null;
  /** Account default deal currency. Falls back to DEFAULT_CURRENCY
   *  while loading or when no account is resolved, so callers can use
   *  it unconditionally. */
  defaultCurrency: string;
  /** True if `accountRole === 'owner'`. */
  isOwner: boolean;
  /** True if `accountRole === 'admin'` (does NOT include owner — use canManageMembers for "admin or above"). */
  isAdmin: boolean;
  /** True if `accountRole === 'agent'`. */
  isAgent: boolean;
  /** True if `accountRole === 'viewer'`. */
  isViewer: boolean;
  /** True if the caller can manage members (admin+). */
  canManageMembers: boolean;
  /** True if the caller can edit account-wide settings (admin+). */
  canEditSettings: boolean;
  /** True if the caller can send messages and edit operational data (agent+). */
  canSendMessages: boolean;

  // ----------------------------------------------------------
  // Workspaces (migration 083): one login, one profile row per
  // workspace (account), exactly one of them active.
  // ----------------------------------------------------------

  /** Every workspace the person belongs to, active first (my_workspaces()).
   *  Empty while loading, and on a database without migration 083. */
  workspaces: Workspace[];
  /** The workspace the app is working in — `accountId` once loaded. */
  activeWorkspaceId: string | null;
  /** True if the active role is `bank_guest`: team chat only. */
  isBankGuest: boolean;
  /**
   * Make `accountId` the active workspace, then reload the app there
   * (a hard navigation, so realtime channels and caches restart in the
   * new workspace): on `next` when it is an in-app path the person's
   * role there may open (`workspaceEntryPath`), else on its landing
   * page. Rejects with the server's reason when refused.
   */
  switchWorkspace: (accountId: string, next?: string) => Promise<void>;
  /**
   * Reload the app in the workspace the server has already made active
   * (archiving this one moves the caller out, migration 105), landing
   * as a switch does: caches dropped, other tabs told, `role`'s landing
   * page.
   */
  reloadIntoActiveWorkspace: (role: AccountRole | null) => void;
  /**
   * A switch that already happened server-side but whose navigation
   * waits (creating a workspace shows its results first): drop caches,
   * stop this page's fetches and tell the other tabs, as a switch does.
   */
  announceWorkspaceSwitch: (role: AccountRole | null) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** Attempts at the profile lookup, including the first. */
const PROFILE_FETCH_ATTEMPTS = 2;
const PROFILE_FETCH_RETRY_MS = 1500;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Shape of the `profiles` select below. */
interface ProfileRow {
  id: string;
  full_name: string | null;
  email: string;
  avatar_url: string | null;
  role: string | null;
  beta_features: string[] | null;
  account_id: string | null;
  account_role: string | null;
  /** Migration 069. Absent on a database that predates it. */
  deactivated_at?: string | null;
  /** Migration 083. Absent on a database that predates it. */
  is_active?: boolean | null;
  /** Migration 192. Absent on a database that predates it. */
  department?: string | null;
  /** Migration 198. Absent on a database that predates it. */
  may_review_all_calls?: boolean | null;
  /** Migration 259. Absent on a database that predates it. */
  preferred_language?: string | null;
}

// What one workspace handed over to a screen of this tab (campaign and
// recycle audiences, a composer prefill) is not carried into another.
function sweepWorkspaceHandoffsFromBrowser(): void {
  for (const area of ["localStorage", "sessionStorage"] as const) {
    try {
      sweepWorkspaceHandoffs(window[area]);
    } catch {
      // storage blocked: nothing was written either
    }
  }
}

/** Other tabs of this browser follow a workspace switch (see below). */
const WORKSPACE_CHANNEL = "taamul-connect:workspace";

// Per-user browser storage (team-chat drafts, recent dials, handed-over
// audiences) is shared by every login on a browser: sign-out and a user
// change remove it.
function sweepBrowserStorage(): void {
  for (const area of ["localStorage", "sessionStorage"] as const) {
    try {
      sweepPerUserBrowserStorage(window[area]);
    } catch {
      // storage blocked: nothing was written either
    }
  }
}

/**
 * SQL `department_restricted()` (192) as the caller; the server's
 * `getCurrentAccount` makes the same call. Never throws; null on any
 * failure (a missing function included).
 */
async function readDepartmentRestricted(
  supabase: ReturnType<typeof createClient>,
  accountId: string,
  department: Department,
): Promise<boolean | null> {
  try {
    const { data, error } = await supabase.rpc("department_restricted", {
      p_account: accountId,
      p_department: department,
    });
    return error || typeof data !== "boolean" ? null : data;
  } catch {
    return null;
  }
}

/**
 * The same, false on any failure, for a page that is loading: RLS and
 * the server guards still hold, so a hiccup must not hide the sales areas.
 */
async function fetchDepartmentRestricted(
  supabase: ReturnType<typeof createClient>,
  accountId: string,
  department: Department,
): Promise<boolean> {
  return (
    (await readDepartmentRestricted(supabase, accountId, department)) ?? false
  );
}

/**
 * Ask the server to move the caller's active workspace. Null on
 * success, else the reason. Never throws: the deactivation path below
 * must reach its own fallback whatever the network does.
 */
async function requestWorkspaceSwitch(
  accountId: string,
): Promise<string | null> {
  try {
    const res = await fetch("/api/workspaces/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId }),
    });
    if (res.ok) return null;
    const body: unknown = await res.json().catch(() => null);
    const error =
      body && typeof body === "object" && "error" in body
        ? (body as { error: unknown }).error
        : null;
    return typeof error === "string" && error ? error : `HTTP ${res.status}`;
  } catch (err) {
    return err instanceof Error ? err.message : "network error";
  }
}

/**
 * AuthProvider — wrap this around the dashboard layout.
 * Makes ONE getSession() call for the whole tree instead of one per
 * component, avoiding internal lock contention in the Supabase client.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [account, setAccount] = useState<AccountSummary | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [signingOut, setSigningOut] = useState(false);
  const signingOutRef = useRef(false);
  const [sessionStalled, setSessionStalled] = useState(false);
  const retrySessionRef = useRef<() => void>(() => {});
  const retrySession = useCallback(() => retrySessionRef.current(), []);
  const t = useTranslations("AccountAccess");
  // Why the account/role couldn't be established, when it couldn't.
  // Null on the happy path.
  const [statusDetail, setStatusDetail] = useState<string | null>(null);
  // Tracked separately from `loading`. The session settles fast (one
  // local cookie read); the profile fetch crosses the network and
  // settles later. Callers that gate on `profile.*` need to know which
  // window they're in — see the type doc above.
  const [profileLoading, setProfileLoading] = useState(true);

  // Tracks the user ID we've successfully initiated/completed fetching
  // a profile for. This prevents redundant re-fetches and toggling
  // profileLoading back to true on window focus events/token refresh.
  const lastFetchedUserIdRef = useRef<string | null>(null);

  // What this tab shows, for the profile watch to compare with; null
  // while nothing settled is shown. Written with `setProfile`, not from
  // the render after it, and a new object each time: an answer that
  // comes back to another object is late.
  const shownRef = useRef<{
    userId: string;
    profile: Profile & { account_id: string; account_role: AccountRole };
  } | null>(null);
  const [profileNotice, setProfileNotice] = useState<ProfileNotice | null>(
    null,
  );

  // Set by the effect that watches the profile.
  const checkProfileRef = useRef<() => void>(() => {});

  // Every change this tab asks for names the workspace it shows; refused
  // as another one's, the check that says so runs at once.
  useEffect(
    () =>
      installWorkspaceHeader(
        () => shownRef.current?.profile.account_id ?? null,
        () => checkProfileRef.current(),
      ),
    [],
  );

  // Every switch lands here: drop what the old workspace cached, tell
  // this browser's other tabs (they share the active workspace, which
  // is a database flag, not per tab), and load the new workspace's
  // landing page from scratch, or `next` once `workspaceEntryPath` has
  // checked it is an in-app path that role may open. The other tabs
  // go to the landing page.
  const workspaceChannelRef = useRef<BroadcastChannel | null>(null);
  // The part of a switch that can happen before the navigation (a
  // workspace created while its results dialog is still open).
  const announceWorkspaceSwitch = useCallback((role: AccountRole | null) => {
    clearClientCache();
    leaveSession();
    sweepWorkspaceHandoffsFromBrowser();
    try {
      workspaceChannelRef.current?.postMessage({ type: "switched", role });
    } catch {
      // Closed channel: the other tabs follow on their next load.
    }
  }, []);
  const enterWorkspace = useCallback(
    (role: AccountRole | null, next?: string) => {
      announceWorkspaceSwitch(role);
      window.location.assign(workspaceEntryPath(role, next));
    },
    [announceWorkspaceSwitch],
  );

  // Load the workspace that is already the active one, telling nobody:
  // another tab may hold text typed and not yet sent.
  const followWorkspace = useCallback((role: AccountRole | null) => {
    clearClientCache();
    leaveSession();
    sweepWorkspaceHandoffsFromBrowser();
    window.location.assign(workspaceHomePath(role));
  }, []);

  // Shared across init, auth-state-change listener, and the exposed
  // refreshProfile() callback. Reads the current session's user id and
  // pulls the matching profile row along with its account summary.
  const fetchProfile = useCallback(async (userId: string) => {
    const supabase = createClient();
    setProfileLoading(true);
    setStatusDetail(null);
    setProfileNotice(null);
    shownRef.current = null;
    lastFetchedUserIdRef.current = userId;
    // Start the account read NOW, in parallel with the profile read
    // below, rather than after it. These are two sequential round trips
    // on the critical path of every full page load, and on a tunnelled
    // self-host each one costs ~700ms — the profile has to land before
    // any screen can decide what the user may do. `Promise.resolve`
    // is what starts it: a PostgREST builder sends nothing until its
    // `then` is called, so holding the bare builder ran it after the
    // profile read after all.
    //
    // No account id is needed to ask: `accounts_select` is
    // `USING (is_account_member(id))` (migration 017), so this returns
    // exactly the caller's own account. The result is still matched
    // against `profile.account_id` below and falls back to the point
    // lookup if it somehow disagrees, so the guarantee is unchanged.
    // Never rejects: a failure reads as null, handled at the point of use.
    const accountsRead = Promise.resolve(
      supabase.from("accounts").select("id, name, default_currency"),
    ).then(
      (r) => (r.error ? null : (r.data ?? [])),
      () => null,
    );
    // The person's workspaces (migration 083), for the switcher, for a
    // bank guest's account name (a guest cannot read `accounts`), and
    // for leaving a deactivated workspace. In parallel too. A database
    // without 083 reads as none; null is not known, which must never
    // pass for "none is left" below.
    const workspacesRead = Promise.resolve(supabase.rpc("my_workspaces")).then(
      (r): Workspace[] | null =>
        isMissingFunction(r.error)
          ? []
          : r.error || !Array.isArray(r.data)
            ? null
            : parseMyWorkspaces(r.data),
      () => null,
    );
    // A switch navigates away; keep the loading state rather than flash
    // the error alert for the profile this tab is about to replace.
    let leaving = false;

    try {
      let data: ProfileRow | null = null;
      for (let attempt = 1; ; attempt++) {
        const result = await supabase
          .from("profiles")
          // `*`, not a column list: `deactivated_at` (migration 069)
          // and `is_active` (083) may not exist yet, and naming a
          // missing column fails the whole read — which locks every
          // user out of the UI.
          .select("*")
          // One row per workspace since 083 (RLS hands a person all of
          // their own), so not `.maybeSingle()`, which errors for anyone
          // in two workspaces: take the active row.
          .eq("user_id", userId);

        if (!result.error) {
          data = pickActiveProfile(result.data as ProfileRow[] | null);
          break;
        }

        const error = result.error;
        console.error("[AuthProvider] fetchProfile error:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        // One hiccup here used to lock the session read-only for good:
        // the profile stayed null, so every `useCan` gate answered
        // false and no page offered a way to recover (issue #471).
        // Retry, then hand the reason to the UI.
        if (attempt < PROFILE_FETCH_ATTEMPTS) {
          await sleep(PROFILE_FETCH_RETRY_MS);
          continue;
        }
        lastFetchedUserIdRef.current = null;
        setStatusDetail(error.message);
        return;
      }

      const workspacesAnswer = await workspacesRead;
      const workspaceList = workspacesAnswer ?? [];
      setWorkspaces(workspaceList);

      if (data?.deactivated_at && !workspacesAnswer) {
        // Another workspace may still be open: signing out here would end
        // every session of somebody who still works. The access alert
        // shows this with a Retry.
        lastFetchedUserIdRef.current = null;
        setProfile(null);
        setAccount(null);
        setStatusDetail(
          "this workspace was deactivated; your other workspaces could not be read",
        );
        return;
      }

      if (data?.deactivated_at) {
        // An admin deactivated this membership (migration 069) — since
        // 083 that is one workspace, not the login. If another of the
        // person's workspaces is still open, move there: signing them
        // out would only land them back here at the next sign-in, and
        // out again.
        const fallback = fallbackWorkspace(
          workspaceList,
          data.account_id ?? null,
        );
        if (fallback) {
          const failure = await requestWorkspaceSwitch(fallback.accountId);
          if (!failure) {
            leaving = true;
            enterWorkspace(fallback.role);
            return;
          }
          // Still signed in: their other workspace is open to them. The
          // access alert shows this with a Retry, and the switcher works.
          lastFetchedUserIdRef.current = null;
          setStatusDetail(
            `this workspace was deactivated; switching to ${fallback.name} failed: ${failure}`,
          );
          return;
        }
        // Every membership is deactivated, so the login is banned and
        // RLS already returns them nothing, but a tab opened earlier
        // still holds a session; end it rather than leave them on a
        // dashboard that silently shows nothing. The default (global)
        // sign-out also revokes their refresh tokens.
        // If the global sign-out is refused, still clear the local
        // session: the middleware bounces a signed-in visitor off
        // /login, which would otherwise loop back here.
        const { error: signOutError } = await signOutReleasingPush(() =>
          supabase.auth.signOut()
        ).catch((err: unknown) => ({ error: err }));
        if (signOutError) await supabase.auth.signOut({ scope: "local" });
        leaveSession();
        sweepBrowserStorage();
        window.location.href = "/login?deactivated=1";
        return;
      }

      // The person's saved interface language (259) follows them to this
      // device: sign-in writes the cookie, but a session restored here
      // (or a choice made on another device since) skipped that. Reload
      // once to render in it; the cookie then matches and this is a no-op.
      if (data && syncLocaleCookie(data.preferred_language)) {
        leaving = true;
        window.location.reload();
        return;
      }

      if (data) {
        // Narrow the DB enum into our AccountRole union. The DB
        // constraint should make this unconditional, but a future
        // migration that broadens the enum without updating TS would
        // otherwise crash here — fall back to null and let UI gates
        // treat the caller as least-privileged.
        const accountRole = isAccountRole(data.account_role)
          ? data.account_role
          : null;

        // Load the account with a plain lookup by id instead of an
        // embedded FK join. The embed (`account:accounts!inner(...)`)
        // forces PostgREST to resolve the profiles.account_id →
        // accounts.id relationship from its schema cache; a stale cache
        // (common right after a migration adds the FK) makes it fail
        // hard with PGRST200 and blanks the whole profile — the user
        // then loses account context everywhere (issue #294). A point
        // lookup by id needs no relationship inference, so the profile
        // (with account_id / account_role) still resolves even if the
        // account name lookup itself can't.
        let accountRow: AccountSummary | null = null;
        // A bank guest cannot read `accounts` (083): skip the point
        // lookup's round trip and name the account from the list below.
        if (data.account_id && !isBankGuestRole(accountRole)) {
          // The parallel read above has usually already landed. Take the
          // row matching this profile's account_id; anything else (an
          // error, or a set that somehow doesn't contain it) falls
          // through to the original point lookup.
          const parallel =
            (await accountsRead)?.find((a) => a.id === data!.account_id) ??
            null;

          const { data: account, error: accountErr } = parallel
            ? { data: parallel, error: null }
            : await supabase
                .from("accounts")
                // default_currency added in migration 021; narrowed to the
                // USD fallback below for older schemas where it reads null.
                .select("id, name, default_currency")
                .eq("id", data.account_id)
                .maybeSingle();
          if (accountErr) {
            console.error("[AuthProvider] fetchAccount error:", {
              message: accountErr.message,
              details: accountErr.details,
              hint: accountErr.hint,
              code: accountErr.code,
            });
          } else if (account) {
            accountRow = {
              id: account.id,
              name: account.name,
              default_currency: account.default_currency ?? DEFAULT_CURRENCY,
            };
          }
        }
        if (!accountRow && data.account_id) {
          // my_workspaces() names the account for anyone who cannot
          // read it: a bank guest, or a read that failed above.
          const entry = workspaceList.find(
            (w) => w.accountId === data!.account_id,
          );
          if (entry) {
            accountRow = {
              id: entry.accountId,
              name: entry.name,
              default_currency: DEFAULT_CURRENCY,
            };
          }
        }

        const department = toDepartment(data.department);
        const salesRestricted =
          !!data.account_id &&
          !!accountRole &&
          !isBankGuestRole(accountRole) &&
          // A profile with no `department` key predates migration 192.
          "department" in data &&
          // Owners and admins are exempt: no round trip for them.
          !hasMinRole(accountRole, "admin") &&
          isSalesRestricted({
            role: accountRole,
            department,
            restricted: await fetchDepartmentRestricted(
              supabase,
              data.account_id,
              department,
            ),
          });

        const loaded: Profile = {
          id: data.id,
          full_name: data.full_name,
          email: data.email,
          avatar_url: data.avatar_url,
          role: data.role,
          // `beta_features` is `NOT NULL DEFAULT ARRAY[]` in the DB, but
          // narrow defensively in case the column hasn't been migrated yet
          // (older deployments running 011 lazily) — `null` reads as no
          // opt-ins, which is the safe default for any future beta gate.
          beta_features: data.beta_features ?? [],
          account_id: data.account_id ?? null,
          account_role: accountRole,
          department,
          sales_restricted: salesRestricted,
          may_review_all_calls:
            data.may_review_all_calls === true &&
            !isBankGuestRole(accountRole),
          preferred_language: isLocale(data.preferred_language)
            ? data.preferred_language
            : null,
        };
        setProfile(loaded);
        if (data.account_id && accountRole) {
          shownRef.current = {
            userId,
            profile: {
              ...loaded,
              account_id: data.account_id,
              account_role: accountRole,
            },
          };
        }
        setAccount(accountRow);
        if (!data.account_id || !accountRole) {
          // The row exists but carries no tenancy. Migration 017 made
          // both columns NOT NULL for new signups, so this is a user
          // whose bootstrap didn't complete (handle_new_user swallows a
          // failure as a WARNING) or one predating that migration.
          // Every insert and update they attempt will be denied by RLS.
          setStatusDetail(
            `profile ${data.id} has no ${!data.account_id ? "account_id" : "account_role"}`,
          );
        }
      } else {
        lastFetchedUserIdRef.current = null;
        setStatusDetail("no profiles row for the signed-in user");
      }
    } catch (err) {
      console.error("[AuthProvider] fetchProfile threw:", err);
      lastFetchedUserIdRef.current = null;
      setStatusDetail(err instanceof Error ? err.message : "profile fetch failed");
    } finally {
      if (!leaving) setProfileLoading(false);
    }
  }, [enterWorkspace]);

  // `leaveSession()` stops every fetch in a page that is navigating away
  // because the session or workspace changed under it. A Back that
  // restores that page from bfcache would show the old workspace with
  // nothing able to load, so it loads again instead.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (
        shouldReloadOnPageShow({
          persisted: event.persisted,
          leaving: isLeavingSession(),
        })
      ) {
        window.location.reload();
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // Another tab of this browser switched workspace: the database's
  // active workspace is now that one for this tab too, so follow it
  // rather than keep showing the old workspace over the new one's data.
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(WORKSPACE_CHANNEL);
    workspaceChannelRef.current = channel;
    channel.onmessage = (event: MessageEvent) => {
      const role: unknown = (event.data as { role?: unknown } | null)?.role;
      followWorkspace(isAccountRole(role) ? role : null);
    };
    return () => {
      workspaceChannelRef.current = null;
      channel.close();
    };
  }, [followWorkspace]);

  useEffect(() => {
    const supabase = createClient();
    let mounted = true;
    let status: SessionStatus = "unknown";
    let attempts = 0;
    let retries = 0;
    let checkStartedAt: number | null = null;
    let recheckTimer: ReturnType<typeof setTimeout> | undefined;

    // A slow or failed refresh is not "nobody is signed in": the shell
    // says it is reconnecting and the tab keeps asking.
    const stalledTimer = setTimeout(() => {
      if (!mounted || status !== "unknown") return;
      console.warn("[AuthProvider] session still unknown after 3s");
      setSessionStalled(true);
    }, 3000);

    const settle = (
      answer: "signed_in" | "signed_out",
      currentUser: User | null,
    ) => {
      status = answer;
      clearTimeout(stalledTimer);
      clearTimeout(recheckTimer);
      setSessionStalled(false);
      // Screen data is per user: a sign-out (here or in another tab) or
      // a different user signing in to this tab empties it.
      if (noteSessionUser(currentUser?.id ?? null)) {
        clearClientCache();
        sweepBrowserStorage();
        // Nothing of the person who was here may keep showing on this
        // screen. Best effort: the dashboard's repair settles the rest.
        void releasePushOnSessionChange(currentUser?.id ?? null);
      }
      setUser(currentUser);

      if (currentUser) {
        // Don't block session loading on profile fetch — chrome
        // (header, sidebar) can render from the user object alone,
        // profile enriches async. Callers that need to branch on
        // profile data gate on `profileLoading` instead.
        if (currentUser.id !== lastFetchedUserIdRef.current) {
          fetchProfile(currentUser.id);
        }
      } else {
        // No user → no profile to load. Flip profileLoading off so
        // pages that gate on it don't wait forever on the logged-out
        // path (the route guard or redirect should fire instead).
        lastFetchedUserIdRef.current = null;
        shownRef.current = null;
        setProfileNotice(null);
        setProfile(null);
        setAccount(null);
        setWorkspaces([]);
        setProfileLoading(false);
      }

      setLoading(false);
    };

    // Only while the session is unknown; once it is, the events say.
    const check = async () => {
      if (!mounted || status !== "unknown" || checkStartedAt !== null) return;
      clearTimeout(recheckTimer);
      checkStartedAt = Date.now();
      let currentUser: User | null = null;
      let error: unknown = null;
      try {
        const answer = await supabase.auth.getSession();
        currentUser = answer.data.session?.user ?? null;
        error = answer.error;
      } catch (err) {
        error = err;
      }
      checkStartedAt = null;
      if (error) console.error("[AuthProvider] getSession error:", error);
      if (!mounted || status !== "unknown") return;
      const answer = statusFromAnswer(currentUser, error);
      if (answer !== "unknown") return settle(answer, currentUser);
      recheckTimer = setTimeout(recheck, recheckDelayMs(attempts++));
    };
    const recheck = () => {
      if (!mounted || status !== "unknown" || checkStartedAt !== null) return;
      // As auth-js itself: a hidden tab does not refresh. It asks at
      // once when it is shown.
      if (document.visibilityState === "hidden") return;
      forgetRefreshFailure(supabase.auth);
      void check();
    };
    retrySessionRef.current = () => {
      const action = retryAction({
        online: navigator.onLine !== false,
        retries: retries++,
        checkingForMs: checkStartedAt && Date.now() - checkStartedAt,
      });
      if (action === "reload") window.location.reload();
      else recheck();
    };
    // A tab stays open for days: a workspace switched on another device,
    // a new role or department, or a deactivation in one of several
    // workspaces reaches it here. Quiet: never `profileLoading`, and an
    // answer that is doubtful or late changes nothing.
    let lastWatchAt: number | null = null;
    let watches = 0;
    const watchProfile = async (trigger: "visibility" | "token" | "refused") => {
      const before = shownRef.current;
      if (!mounted || !before) return;
      const now = Date.now();
      const visible = document.visibilityState === "visible";
      if (!profileCheckDue({ trigger, visible, lastCheckAt: lastWatchAt, now }))
        return;
      lastWatchAt = now;
      const watch = ++watches;
      const late = () =>
        !mounted ||
        watch !== watches ||
        shownRef.current !== before ||
        isLeavingSession();
      try {
        const row = watchedActiveRow<ProfileRow>(
          await supabase
            .from("profiles")
            .select("*")
            .eq("user_id", before.userId),
        );
        if (!row || late()) return;
        const shown = before.profile;
        const change = compareProfile(shown, row);
        if (change.kind === "switched" || change.kind === "deactivated") {
          setProfileNotice(change);
          return;
        }
        // The workspace shown is the active one: switched back, say.
        setProfileNotice(null);
        if (change.kind === "none") return;

        const { role, department } = change;
        let restricted: boolean | null = false;
        if (
          !isBankGuestRole(role) &&
          !hasMinRole(role, "admin") &&
          "department" in row
        ) {
          restricted = await readDepartmentRestricted(
            supabase,
            shown.account_id,
            department,
          );
          if (late()) return;
        }
        const profile = {
          ...shown,
          account_role: role,
          department,
          // Not known (the department read failed): keep what was shown,
          // but a role the restriction never applies to is never kept.
          sales_restricted: isSalesRestricted({
            role,
            department,
            restricted: restricted ?? shown.sales_restricted === true,
          }),
          may_review_all_calls:
            row.may_review_all_calls === true && !isBankGuestRole(role),
        };
        shownRef.current = { userId: before.userId, profile };
        setProfile(profile);
      } catch (err) {
        console.warn("[AuthProvider] profile check failed:", err);
      }
    };
    checkProfileRef.current = () => void watchProfile("refused");
    const onVisibility = () => {
      recheck();
      void watchProfile("visibility");
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", recheck);
    const stopListening = listenForExplicitSignOut();

    void check();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!mounted) return;
      const currentUser = session?.user ?? null;
      const answer = statusFromEvent(event, currentUser);
      if (answer) settle(answer, currentUser);
      // After this callback: auth-js holds its lock while it runs.
      if (event === "TOKEN_REFRESHED") {
        setTimeout(() => void watchProfile("token"), 0);
      }
    });

    return () => {
      mounted = false;
      checkProfileRef.current = () => {};
      clearTimeout(stalledTimer);
      clearTimeout(recheckTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", recheck);
      stopListening();
      subscription.unsubscribe();
    };
  }, [fetchProfile]);

  const signOut = useCallback(async () => {
    // One under way ends this session by itself, however long it takes.
    if (signingOutRef.current) return;
    signingOutRef.current = true;
    setSigningOut(true);
    let slow: string | number | undefined;
    const ended = await signOutThisDevice(createClient().auth, () => {
      slow ??= toast.loading(t("stillSigningOut"));
    });
    if (!ended) {
      signingOutRef.current = false;
      setSigningOut(false);
      if (slow !== undefined) toast.dismiss(slow);
      toast.error(t("signOutFailed"));
      return;
    }
    leaveSession();
    sweepBrowserStorage();
    setUser(null);
    setProfile(null);
    setAccount(null);
    setWorkspaces([]);
    window.location.href = "/login";
  }, [t]);

  const followProfileNotice = useCallback(() => {
    // Deactivated: the load runs that path (the next workspace, or out).
    if (profileNotice?.kind === "switched") followWorkspace(profileNotice.role);
    else window.location.reload();
  }, [profileNotice, followWorkspace]);
  const dismissProfileNotice = useCallback(() => setProfileNotice(null), []);

  const switchWorkspace = useCallback(
    async (accountId: string, next?: string) => {
      const failure = await requestWorkspaceSwitch(accountId);
      if (failure) throw new Error(failure);
      const target = workspaces.find((w) => w.accountId === accountId);
      // Without the target's role (a stale list), `next` can't be vetted
      // for that role — a bank guest could be sent to the inbox — so
      // enter at the workspace's home instead.
      enterWorkspace(target?.role ?? null, target ? next : undefined);
    },
    [workspaces, enterWorkspace],
  );

  const refreshProfile = useCallback(async () => {
    if (!user?.id) return;
    await fetchProfile(user.id);
  }, [user?.id, fetchProfile]);

  // Derive the role booleans once per profile change rather than on
  // every consumer render. Cheap regardless, but the memo also gives
  // each derived value a stable identity for React.memo / useEffect
  // dependencies downstream.
  const derived = useMemo(() => {
    const role = profile?.account_role ?? null;
    return {
      accountRole: role,
      department: profile?.department ?? DEFAULT_DEPARTMENT,
      salesRestricted: profile?.sales_restricted ?? false,
      reviewsAllCalls: profile?.may_review_all_calls ?? false,
      accountId: profile?.account_id ?? null,
      isOwner: role === "owner",
      isAdmin: role === "admin",
      isAgent: role === "agent",
      isViewer: role === "viewer",
      canManageMembers: role ? canManageMembersFor(role) : false,
      canEditSettings: role ? canEditSettingsFor(role) : false,
      canSendMessages: role ? canSendMessagesFor(role) : false,
      isBankGuest: isBankGuestRole(role),
    };
  }, [
    profile?.account_role,
    profile?.account_id,
    profile?.department,
    profile?.sales_restricted,
    profile?.may_review_all_calls,
  ]);

  const activeWorkspaceId =
    derived.accountId ??
    workspaces.find((w) => w.isActive)?.accountId ??
    null;

  // Signed out is not a broken account — the shell redirects to /login
  // before anything reads this.
  const accountStatus: AccountStatus = !user
    ? "loading"
    : profileLoading
      ? "loading"
      : !profile
        ? "error"
        : derived.accountId && derived.accountRole
          ? "ready"
          : "unlinked";

  // One stable object per actual change. A fresh literal here re-rendered
  // every `useAuth()` consumer (sidebar, header, every page) whenever the
  // provider rendered for any reason, even with nothing changed.
  const defaultCurrency = account?.default_currency ?? DEFAULT_CURRENCY;
  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      profile,
      loading,
      profileLoading,
      signOut,
      signingOut,
      sessionStalled,
      retrySession,
      refreshProfile,
      profileNotice,
      followProfileNotice,
      dismissProfileNotice,
      account,
      defaultCurrency,
      accountStatus,
      accountStatusDetail: statusDetail,
      ...derived,
      workspaces,
      activeWorkspaceId,
      switchWorkspace,
      reloadIntoActiveWorkspace: enterWorkspace,
      announceWorkspaceSwitch,
    }),
    [
      user,
      profile,
      loading,
      profileLoading,
      signOut,
      signingOut,
      sessionStalled,
      retrySession,
      refreshProfile,
      profileNotice,
      followProfileNotice,
      dismissProfileNotice,
      account,
      defaultCurrency,
      accountStatus,
      statusDetail,
      derived,
      workspaces,
      activeWorkspaceId,
      switchWorkspace,
      enterWorkspace,
      announceWorkspaceSwitch,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * useAuth — read the shared auth state from context.
 * Must be used inside an <AuthProvider>.
 */
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    // Fallback for components rendered outside the provider (shouldn't
    // happen in normal flow, but don't crash the page). Account state
    // collapses to least-privileged null — every `canX` boolean is
    // false so UI gates fail closed.
    return {
      user: null,
      profile: null,
      loading: false,
      profileLoading: false,
      signOut: async () => {
        window.location.href = "/login";
      },
      signingOut: false,
      sessionStalled: false,
      retrySession: () => {},
      refreshProfile: async () => {},
      profileNotice: null,
      followProfileNotice: () => {},
      dismissProfileNotice: () => {},
      account: null,
      defaultCurrency: DEFAULT_CURRENCY,
      // Outside the provider there is nothing to resolve yet — 'loading'
      // keeps the access alert from firing on, say, the login page.
      accountStatus: "loading",
      accountStatusDetail: null,
      accountId: null,
      accountRole: null,
      department: DEFAULT_DEPARTMENT,
      salesRestricted: false,
      reviewsAllCalls: false,
      isOwner: false,
      isAdmin: false,
      isAgent: false,
      isViewer: false,
      canManageMembers: false,
      canEditSettings: false,
      canSendMessages: false,
      workspaces: [],
      activeWorkspaceId: null,
      isBankGuest: false,
      switchWorkspace: async () => {},
      reloadIntoActiveWorkspace: () => {},
      announceWorkspaceSwitch: () => {},
    };
  }
  return ctx;
}
