'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { staffAvatarUrl } from '@/lib/media/staff-avatar';
import {
  callUserIds,
  retryDelay,
  withCallPeople,
  type CallPeople,
  type CallPersonRow,
} from '@/lib/meetings/session/call-people';
import { isInCall } from '@/lib/meetings/session/session';
import { createClient } from '@/lib/supabase/client';

import { useWorkspaceMembers } from '../use-workspace-members';
import { useMeetingSession, type ActiveCall } from './meeting-session-provider';

const NOBODY: CallPeople = {};
const noSubscribe = () => () => {};

/**
 * Names and pictures inside a call, for every part of the room: the staff
 * list first, then the people of the held call it does not name.
 */
export function useCallPeople() {
  const { session, roomUiFor } = useMeetingSession();
  const { engine } = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot
  );
  const ui = engine ? roomUiFor(engine) : null;
  const people = useSyncExternalStore(
    ui?.subscribe ?? noSubscribe,
    () => ui?.getSnapshot().people ?? NOBODY,
    () => NOBODY
  );
  const {
    members,
    failed,
    nameOf: listed,
    avatarOf: pictured,
  } = useWorkspaceMembers();

  const nameOf = useCallback(
    (userId: string) => listed(userId) || people[userId]?.name || null,
    [listed, people]
  );
  const avatarOf = useCallback(
    (userId: string) =>
      pictured(userId) ?? staffAvatarUrl(people[userId]?.avatarUrl),
    [pictured, people]
  );
  /** Their name is still being asked for. */
  const isNaming = useCallback(
    (userId: string) => !listed(userId) && !people[userId],
    [listed, people]
  );
  return { listRead: members.length > 0 || failed, nameOf, avatarOf, isNaming };
}

/**
 * Asks who is in the held call when somebody turns up whom the staff list
 * does not name; a read that fails is tried again. Mounted once, by the
 * layer that holds the call.
 */
export function useLoadCallPeople({ call, meetingId, roomUi }: ActiveCall) {
  const { listRead, nameOf } = useCallPeople();
  // Without a seat the database names nobody.
  const seated = isInCall(call.phase) && call.participantId !== null;
  const wanted =
    seated && listRead
      ? callUserIds(call)
          .filter((id) => !nameOf(id))
          .join()
      : '';

  useEffect(() => {
    if (!wanted) return;
    let live = true;
    let failed = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const { data, error } = await createClient().rpc('meeting_people', {
        p_meeting: meetingId,
      });
      if (!live) return;
      roomUi.setPeople(
        withCallPeople(
          roomUi.getSnapshot().people,
          wanted.split(','),
          error ? null : (data as CallPersonRow[] | null)
        )
      );
      if (error) retry = setTimeout(() => void ask(), retryDelay(++failed));
    };
    void ask();
    return () => {
      live = false;
      clearTimeout(retry);
    };
  }, [wanted, meetingId, roomUi]);
}
