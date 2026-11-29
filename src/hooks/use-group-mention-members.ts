'use client';

import { useCallback, useRef, useState } from 'react';

import {
  fetchMentionMembers,
  mentionTargetKey,
  type MentionMember,
  type MentionTarget,
} from '@/lib/groups/mention-members';

/** Loaded lists, per target, for the page's life. */
const cache = new Map<string, MentionMember[]>();

type Loaded = {
  key: string;
  members: MentionMember[];
  loading: boolean;
  failed: boolean;
};

const idle = (key: string): Loaded => ({
  key,
  members: cache.get(key) ?? [],
  loading: false,
  failed: false,
});

/**
 * A group's members for the composer's "@" picker, loaded the first time
 * `load()` is called (the first "@"), then kept. A failed read can be
 * retried by calling `load()` again. Never throws.
 */
export function useGroupMentionMembers(target: MentionTarget): {
  members: MentionMember[];
  load: () => void;
  loading: boolean;
  failed: boolean;
} {
  const { kind, groupId } = target;
  const key = mentionTargetKey({ kind, groupId });
  const [state, setState] = useState<Loaded>(() => idle(key));
  const inFlight = useRef<string | null>(null);
  // A state left from an earlier target reads as that target's idle one.
  const view = state.key === key ? state : idle(key);

  const load = useCallback(() => {
    if (cache.has(key) || inFlight.current === key) return;
    inFlight.current = key;
    setState({ key, members: [], loading: true, failed: false });
    void fetchMentionMembers({ kind, groupId }).then((list) => {
      if (inFlight.current === key) inFlight.current = null;
      if (list !== null) cache.set(key, list);
      // An answer for a target no longer on screen changes nothing.
      setState((prev) =>
        prev.key !== key
          ? prev
          : list === null
            ? { key, members: [], loading: false, failed: true }
            : { key, members: list, loading: false, failed: false }
      );
    });
  }, [key, kind, groupId]);

  const { loading, failed } = view;
  // Another composer on the page may have loaded this target already.
  const members = cache.get(key) ?? view.members;
  return { members, load, loading, failed };
}
