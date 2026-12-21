'use client';

// ============================================================
// Who may use a number: the draft behind the access dialog.
//
// People reach a number two ways (migration 071): ticked by hand, or
// through a team allocated to it, every member and the leader, kept in
// step with the team by the database. The two lists are edited and saved
// apart, so taking a team off a number never removes someone ticked by
// hand. A number nobody was ever put on is shared; one whose people all
// left is for owners and admins until both lists are saved empty (314).
// ============================================================

import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { channelDisplayName } from '@/lib/whatsapp/channel-management';
import type { NumberRow } from '@/lib/whatsapp/number-overview';
import {
  effectiveAccess,
  savedAccess,
  type EffectiveAccess,
} from '@/lib/whatsapp/team-allocation';

import type { NumberHub } from './use-number-hub';

export function useNumberAccess(
  hub: Pick<
    NumberHub,
    'load' | 'patch' | 'teams' | 'teamsLoaded' | 'liveIds' | 'isLive'
  >
) {
  const t = useTranslations('Settings.numbers');
  const { teams, teamsLoaded, liveIds, isLive } = hub;

  const [row, setRow] = useState<NumberRow | null>(null);
  const [people, setPeople] = useState<string[]>([]);
  const [teamIds, setTeamIds] = useState<string[]>([]);
  // Shows the lists. What a save gives follows from the lists alone: two
  // empty ones share the number, whatever is chosen here.
  const [choosing, setChoosing] = useState(false);
  // Another admin saved meanwhile: what is stored now, null when it could
  // not be read. The draft stays and Save waits for Reload.
  const [changed, setChanged] = useState<{ stored: NumberRow | null } | null>(
    null
  );
  const [rereading, setRereading] = useState(false);
  // The number whose dialog is open, for a save that ends after it closed.
  const openId = useRef<string | null>(null);

  /** What a save would give, recomputed on every tick. */
  const draft: EffectiveAccess = useMemo(
    () =>
      teamsLoaded
        ? effectiveAccess(people, teamIds, teams, liveIds)
        : {
            // The teams stay as they are stored.
            ...savedAccess(
              {
                member_ids: people,
                team_ids: row?.team_ids ?? [],
                team_member_ids: row?.team_member_ids ?? [],
              },
              isLive
            ),
            viaTeams: new Map<string, string[]>(),
          },
    [people, teamIds, teams, teamsLoaded, liveIds, row, isLive]
  );
  // An empty people list on its own leaves the number to its teams or to
  // admins, never to everyone (314): not saved without seeing the teams.
  const emptyWithoutTeams = !teamsLoaded && people.length === 0;

  function open(next: NumberRow) {
    openId.current = next.id;
    setChanged(null);
    setRow(next);
    setPeople(next.member_ids);
    setTeamIds(next.team_ids);
    setChoosing(
      next.member_ids.length > 0 ||
        next.team_ids.length > 0 ||
        next.access_restricted === true
    );
  }

  function shareWithEveryone() {
    setChoosing(false);
    setPeople([]);
    setTeamIds([]);
  }

  /** Back to chosen people: whoever is stored, not an empty list. */
  function choosePeople() {
    if (choosing) return;
    setChoosing(true);
    setPeople(row?.member_ids ?? []);
    setTeamIds(row?.team_ids ?? []);
  }

  function close() {
    openId.current = null;
    setRow(null);
    setChanged(null);
  }

  /** What is stored, into the open dialog; false when it was closed. */
  async function readStored(target: NumberRow): Promise<boolean> {
    setRereading(true);
    const loaded = await hub.load(true);
    setRereading(false);
    if (openId.current !== target.id) return false;
    const stored = loaded?.rows.find((n) => n.id === target.id);
    if (loaded && !stored) {
      toast.error(t('accessGone', { name: channelDisplayName(target) }));
      close();
      return true;
    }
    setChanged({ stored: (loaded?.complete && stored) || null });
    return true;
  }

  async function save() {
    if (!row || changed || rereading || emptyWithoutTeams) return;
    // Direct ticks and teams go separately: the server keeps a team's
    // people apart from the hand-ticked ones. Teams are only sent when the
    // team list loaded: otherwise this would clear them.
    const result = await hub.patch(
      row,
      teamsLoaded
        ? {
            member_ids: people,
            team_ids: teamIds,
            expected_member_ids: row.member_ids,
            expected_team_ids: row.team_ids,
          }
        : { member_ids: people, expected_member_ids: row.member_ids },
      teamsLoaded
        ? {
            team_member_ids: [...draft.viaTeams.keys()],
            access_restricted: !draft.shared,
          }
        : {}
    );
    const name = channelDisplayName(row);
    if (result === 'changed') {
      // Another admin saved meanwhile: the dialog keeps the draft and says
      // what is stored; one closed since gets a message instead.
      if (!(await readStored(row))) toast.error(t('accessChanged', { name }));
      return;
    }
    if (result !== 'saved') return;
    toast.success(
      draft.shared
        ? t('accessShared', { name })
        : draft.adminsOnly
          ? t('accessAdminsOnly', { name })
          : t('accessSaved', { name, count: draft.people.length })
    );
    // Not the dialog of another number, opened while this one was saved.
    if (openId.current === row.id) close();
  }

  /** Reload: take over what is stored, or try to read it again. */
  async function reload() {
    if (!row || !changed) return;
    if (changed.stored) open(changed.stored);
    else await readStored(row);
  }

  return {
    row,
    open,
    close,
    people,
    setPeople,
    teamIds,
    setTeamIds,
    choosing,
    shareWithEveryone,
    choosePeople,
    draft,
    emptyWithoutTeams,
    changed,
    rereading,
    save,
    reload,
  };
}

export type NumberAccess = ReturnType<typeof useNumberAccess>;
