'use client';

/**
 * My worklist (package 029c): what needs action next, ranked in the
 * browser from reads other screens already make (`loadWorklistInputs`,
 * which never throws and names the parts it could not read). There is no worklist API and nothing here
 * writes; each row opens its existing screen.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';

import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import { ErrorState } from '@/components/dashboard/error-state';
import { DeskWorklistCard } from '@/components/desk/desk-worklist-card';
import { MorningBriefPanel } from '@/components/worklist/morning-brief-panel';
import { NextProductCustomers } from '@/components/worklist/next-product-customers';
import { QuietChats } from '@/components/worklist/quiet-chats';
import { WaitingCustomers } from '@/components/worklist/waiting-customers';
import {
  WORKLIST_MY_TEAM,
  WorklistView,
} from '@/components/worklist/worklist-view';
import { useAuth } from '@/hooks/use-auth';
import { useLedTeam } from '@/hooks/use-led-team';
import { createClient } from '@/lib/supabase/client';
import { loadWorklistInputs } from '@/lib/worklist/load';
import {
  mergeWorklistLoad,
  type WorklistLoad,
} from '@/lib/worklist/load-state';
import {
  filterWaitingChats,
  loadWaitingChats,
  mayHaveRows,
  WAITING_CHATS_LIMIT,
  type WaitingChat,
} from '@/lib/worklist/waiting';
import {
  QUIET_CHATS_LIMIT,
  loadQuietChats,
  type QuietChat,
} from '@/lib/worklist/quiet';
import {
  NEXT_PRODUCT_LIMIT,
  loadNextProductCustomers,
  type NextProductCustomer,
} from '@/lib/worklist/next-product';
import { rankWorklist, worklistMode } from '@/lib/worklist/rank';

/** How often the waiting customers are re-read while the page is open. */
const WAITING_REFRESH_MS = 60_000;

export default function WorklistPage() {
  const tWaiting = useTranslations('WorklistWaiting');
  const { user, accountId, accountRole, salesRestricted } = useAuth();
  const { members, nameOf } = useWorkspaceMembers();
  const team = useLedTeam();
  // Both are tagged with the workspace they belong to, so a workspace
  // switch shows loading and Anyone again without resetting state in an
  // effect. Ranked against the moment the reads were made.
  const [loaded, setLoaded] = useState<{
    accountId: string;
    load: WorklistLoad;
    now: number;
    attempt: number;
  } | null>(null);
  // Bumped by Retry; until a load carries the same number, it is on its way.
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // Customers waiting for a reply (migration 238), tagged like `loaded`.
  // `rows` null: never had a good read; a failed refresh keeps the last.
  const [waiting, setWaiting] = useState<{
    accountId: string;
    rows: WaitingChat[] | null;
    now: number;
    failed: boolean;
    attempt: number;
  } | null>(null);
  const [waitingAttempt, setWaitingAttempt] = useState(0);
  // "Gone quiet" (380), tagged like `waiting`. A failed read keeps the
  // last good rows; never read: the section stays hidden.
  const [quiet, setQuiet] = useState<{
    accountId: string;
    rows: QuietChat[];
    now: number;
  } | null>(null);
  // "Ready for a next product" (410), tagged and kept like `quiet`.
  const [nextProduct, setNextProduct] = useState<{
    accountId: string;
    rows: NextProductCustomer[];
    now: number;
  } | null>(null);
  const retryWaiting = useCallback(() => setWaitingAttempt((n) => n + 1), []);
  const [filter, setFilter] = useState({ accountId, userId: '' });
  const assignedTo = filter.accountId === accountId ? filter.userId : '';
  const teamView = assignedTo === WORKLIST_MY_TEAM && team.canLead;
  const teamFailed = teamView && team.failed;
  // null while the profile loads: not the same as a guest's empty list.
  const mode = accountRole === null ? null : worklistMode(accountRole);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    const now = Date.now();
    void loadWorklistInputs(createClient(), fetch, now, {
      cases: !salesRestricted,
    }).then((read) => {
      if (!live) return;
      setLoaded((prev) => ({
        accountId,
        load: mergeWorklistLoad(
          prev?.accountId === accountId ? prev.load : null,
          read
        ),
        now,
        attempt,
      }));
    });
    return () => {
      live = false;
    };
  }, [accountId, salesRestricted, attempt]);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    const read = () => {
      const now = Date.now();
      void loadWaitingChats(createClient()).then((rows) => {
        if (!live) return;
        setWaiting((prev) => {
          const keep = prev && prev.accountId === accountId ? prev : null;
          return rows
            ? {
                accountId,
                rows,
                now,
                failed: false,
                attempt: waitingAttempt,
              }
            : // A blip keeps the last good rows on screen.
              {
                accountId,
                rows: keep?.rows ?? null,
                now: keep?.now ?? now,
                failed: true,
                attempt: waitingAttempt,
              };
        });
      });
    };
    read();
    // Hidden tabs do not poll; coming back reads once (as /live does).
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') read();
    }, WAITING_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') read();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [accountId, waitingAttempt]);

  // Read on open and whenever the tab comes back: it changes by the day,
  // not the minute, so it is not polled.
  useEffect(() => {
    if (!accountId) return;
    let live = true;
    const read = () => {
      const now = Date.now();
      void loadQuietChats(createClient()).then((rows) => {
        if (live && rows) setQuiet({ accountId, rows, now });
      });
    };
    read();
    const onVisible = () => {
      if (document.visibilityState === 'visible') read();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [accountId]);

  // Changes by the day: read on open and when the tab comes back.
  useEffect(() => {
    if (!accountId) return;
    let live = true;
    const read = () => {
      const now = Date.now();
      void loadNextProductCustomers(createClient()).then((rows) => {
        if (live && rows) setNextProduct({ accountId, rows, now });
      });
    };
    read();
    const onVisible = () => {
      if (document.visibilityState === 'visible') read();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [accountId]);

  const nextProductRows = useMemo(
    () =>
      nextProduct === null ||
      nextProduct.accountId !== accountId ||
      !user ||
      mode === null ||
      (teamView && team.ids === null)
        ? null
        : filterWaitingChats(nextProduct.rows, {
            mode,
            userId: user.id,
            ...(teamView
              ? { team: team.ids }
              : assignedTo && assignedTo !== WORKLIST_MY_TEAM
                ? { assignedTo }
                : {}),
          }),
    [nextProduct, accountId, user, mode, assignedTo, teamView, team.ids]
  );

  const quietRows = useMemo(
    () =>
      quiet === null ||
      quiet.accountId !== accountId ||
      !user ||
      mode === null ||
      (teamView && team.ids === null)
        ? null
        : filterWaitingChats(quiet.rows, {
            mode,
            userId: user.id,
            ...(teamView
              ? { team: team.ids }
              : assignedTo && assignedTo !== WORKLIST_MY_TEAM
                ? { assignedTo }
                : {}),
          }),
    [quiet, accountId, user, mode, assignedTo, teamView, team.ids]
  );

  const waitingRows = useMemo(
    () =>
      waiting === null ||
      waiting.rows === null ||
      waiting.accountId !== accountId ||
      !user ||
      mode === null ||
      (teamView && team.ids === null)
        ? null
        : filterWaitingChats(waiting.rows, {
            mode,
            userId: user.id,
            ...(teamView
              ? { team: team.ids }
              : assignedTo && assignedTo !== WORKLIST_MY_TEAM
                ? { assignedTo }
                : {}),
          }),
    [waiting, accountId, user, mode, assignedTo, teamView, team.ids]
  );

  const items = useMemo(
    () =>
      loaded === null ||
      loaded.accountId !== accountId ||
      !user ||
      // "My team" waits for the roster rather than flash everyone's.
      (teamView && team.ids === null)
        ? null
        : rankWorklist(loaded.load.inputs, loaded.now, {
            userId: user.id,
            role: accountRole,
            ...(teamView
              ? { team: team.ids }
              : assignedTo && assignedTo !== WORKLIST_MY_TEAM
                ? { assignedTo }
                : {}),
          }),
    [loaded, accountId, user, accountRole, assignedTo, teamView, team.ids]
  );

  const options = useMemo(
    () =>
      members.map((m) => ({
        userId: m.user_id,
        name: m.full_name || m.email,
      })),
    [members]
  );

  const waitingFailed =
    waiting !== null && waiting.accountId === accountId && waiting.failed;
  // Each on the whole load, not the filtered rows: a filter can hide
  // every row of a list that was cut off, and the page must still say so.
  const waitingCapped =
    waiting?.rows && waiting.rows.length >= WAITING_CHATS_LIMIT
      ? WAITING_CHATS_LIMIT
      : null;
  const nextProductCapped =
    nextProduct && nextProduct.rows.length >= NEXT_PRODUCT_LIMIT
      ? NEXT_PRODUCT_LIMIT
      : null;

  return (
    <>
      <div className="mx-auto mb-4 w-full max-w-6xl">
        <MorningBriefPanel />
      </div>
      {mode !== 'none' && (
        <div className="mx-auto mb-4 w-full max-w-6xl">
          <WaitingCustomers
            rows={waitingRows}
            nameOf={nameOf}
            failed={teamFailed || waitingFailed}
            onRetry={teamFailed ? team.retry : retryWaiting}
            retrying={
              !teamFailed && waitingFailed && waiting.attempt !== waitingAttempt
            }
            now={waiting?.now ?? 0}
            capped={waitingCapped}
          />
        </div>
      )}
      {mode !== 'none' && !teamFailed && quietRows !== null && (
        <div className="mx-auto mb-4 w-full max-w-6xl">
          <QuietChats
            rows={quietRows}
            nameOf={nameOf}
            now={quiet?.now ?? 0}
            capped={
              quiet && quiet.rows.length >= QUIET_CHATS_LIMIT
                ? QUIET_CHATS_LIMIT
                : null
            }
          />
        </div>
      )}
      {mode !== 'none' &&
        !teamFailed &&
        mayHaveRows(nextProductRows, nextProductCapped) && (
          <div className="mx-auto mb-4 w-full max-w-6xl">
            <NextProductCustomers
              rows={nextProductRows}
              now={nextProduct?.now ?? 0}
              capped={nextProductCapped}
            />
          </div>
        )}
      <DeskWorklistCard />
      {teamFailed && (
        <ErrorState
          message={tWaiting('teamFailed')}
          onRetry={team.retry}
          className="mx-auto mb-4 w-full max-w-6xl"
        />
      )}
      <WorklistView
        // Not loading: the error above says why there is nothing.
        items={teamFailed ? [] : items}
        load={
          teamFailed || loaded?.accountId !== accountId ? null : loaded.load
        }
        onRetry={retry}
        retrying={loaded !== null && loaded.attempt !== attempt}
        mode={mode}
        nameOf={nameOf}
        assignedTo={assignedTo}
        onAssignedTo={(userId) => setFilter({ accountId, userId })}
        members={options}
        teamOption={team.canLead}
        noTeam={teamView && team.ids !== null && team.ids.length <= 1}
        now={loaded?.now ?? 0}
        // Never "Nothing needs action" while customers wait above it,
        // or may wait past the cut of a list a filter emptied.
        emptyLabel={
          teamFailed
            ? tWaiting('teamFailed')
            : mayHaveRows(waitingRows, waitingCapped)
              ? tWaiting('emptyOthers')
              : undefined
        }
      />
    </>
  );
}
