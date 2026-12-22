'use client';

// ============================================================
// What Settings → WhatsApp → Numbers works with: the numbers, who may use
// them, what each gateway answers, and today's figures.
//
// The rows come first and the page is drawn from them; every gateway is
// then asked on its own, and each answer fills in as it arrives. The
// figures, the sending rules and the number for automatic messages are
// extras: a read of them that fails leaves its part out, never the page.
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useFailureWords } from '@/hooks/use-failure-words';

import { forgetNumberLoads } from '@/hooks/use-whatsapp-numbers';
import { staffOnly } from '@/lib/account/members';
import { invalidateCached } from '@/lib/client-cache';
import { setAutomationNote } from '@/lib/staff-alerts/client';
import type { AutomationNumberResponse } from '@/lib/staff-alerts/types';
import type { TeamActivityReport } from '@/lib/team-activity/report';
import {
  NO_ANSWER,
  checkUrl,
  readCheck,
  splitNumbers,
  type JobRow,
  type NumberCheck,
  type NumberRow,
} from '@/lib/whatsapp/number-overview';
import type { TeamRoster } from '@/lib/whatsapp/team-allocation';
import type { AccountMember } from '@/types';

import { answerOrder } from './answer-order';

/** What may be written to one number, by `PATCH /api/whatsapp/channels/<id>`. */
export interface NumberPatch {
  label?: string;
  /** Null takes it off. */
  note?: string | null;
  member_ids?: string[];
  team_ids?: string[];
  /** What the dialog was filled from, so a save never undoes another's. */
  expected_member_ids?: string[];
  expected_team_ids?: string[];
  is_primary?: true;
}

/** `changed`: another admin saved meanwhile, and nothing was written. */
export type PatchResult = 'saved' | 'changed' | 'failed';

/** `GET /api/whatsapp/routes`, as far as the page reads it. */
interface RulesAnswer {
  routes?: JobRow[];
  shared?: string[] | null;
  ai_numbers?: string[] | null;
}

export interface HubLoad {
  rows: NumberRow[];
  /** The people and the teams were read as well. */
  complete: boolean;
}

/**
 * Browser caches that describe which numbers exist or who is on them (inbox
 * banner, contact screen). Dropped after every write here, so the change
 * shows there without a reload.
 */
export function invalidateNumberCaches() {
  invalidateCached('whatsapp-channels:');
  invalidateCached('whatsapp-status:');
  invalidateCached('whatsapp-allocations:');
  forgetNumberLoads();
}

function viewerZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** A GET that answers null instead of failing: for the extras. */
async function readExtra<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

export function useNumberHub() {
  const t = useTranslations('Settings.numbers');
  const failureWords = useFailureWords();

  const [numbers, setNumbers] = useState<NumberRow[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const rowsOrder = useRef(answerOrder());
  // The member roster is what the access dialog edits. If it failed to
  // load, an empty checklist saved back would un-allocate everyone, so
  // access editing is disabled rather than risked.
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [membersLoaded, setMembersLoaded] = useState(false);
  // Same rule for teams: without the team list the dialog cannot show or
  // save team allocations, so it leaves them untouched.
  const [teams, setTeams] = useState<TeamRoster[]>([]);
  const [teamsLoaded, setTeamsLoaded] = useState(false);

  const [checks, setChecks] = useState<Record<string, NumberCheck>>({});
  const [checksRunning, setChecksRunning] = useState(0);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  // The last time each number was asked: an answer to an earlier question
  // must not replace the answer to a later one.
  const asked = useRef<Record<string, number>>({});
  const question = useRef(0);

  // Null: not read yet, or not to be read. Never shown as "no rules".
  const [rules, setRules] = useState<Required<RulesAnswer> | null>(null);
  const [report, setReport] = useState<TeamActivityReport | null>(null);
  const [automation, setAutomation] = useState<AutomationNumberResponse | null>(
    null
  );
  const [extrasLoading, setExtrasLoading] = useState(true);
  const extrasOrder = useRef(answerOrder());

  const [busyId, setBusyId] = useState<string | null>(null);

  /** Ask these numbers' gateways; answers what each one said. */
  const check = useCallback(
    async (
      rows: readonly NumberRow[]
    ): Promise<Record<string, NumberCheck>> => {
      const mine = ++question.current;
      for (const row of rows) asked.current[row.id] = mine;
      setChecksRunning((n) => n + 1);
      const said: Record<string, NumberCheck> = {};
      await Promise.all(
        rows.map(async (row) => {
          let answer = NO_ANSWER;
          try {
            const res = await fetch(checkUrl(row), { cache: 'no-store' });
            answer = readCheck(row.provider, await res.json());
          } catch {
            // No answer says nothing about the number.
          }
          said[row.id] = answer;
          if (asked.current[row.id] !== mine) return;
          setChecks((prev) => ({ ...prev, [row.id]: answer }));
        })
      );
      setChecksRunning((n) => n - 1);
      // Offline, nobody was asked: the time of the last answers stands.
      if (Object.values(said).some((answer) => answer !== NO_ANSWER)) {
        setCheckedAt(new Date());
      }
      return said;
    },
    []
  );

  const load = useCallback(
    async (quiet = false): Promise<HubLoad | null> => {
      const place = rowsOrder.current.ask();
      try {
        const [numbersRes, membersRes, teamsRes] = await Promise.all([
          fetch('/api/whatsapp/channels', { cache: 'no-store' }),
          fetch('/api/account/members', { cache: 'no-store' }),
          fetch('/api/account/teams', { cache: 'no-store' }),
        ]);
        const numbersBody = await numbersRes.json().catch(() => ({}));
        const membersBody = await membersRes.json().catch(() => ({}));
        const teamsBody = await teamsRes.json().catch(() => ({}));
        if (!numbersRes.ok)
          throw new Error(numbersBody?.error || t('loadFailed'));
        const rows: NumberRow[] = numbersBody.channels ?? [];
        const membersOk = membersRes.ok && Array.isArray(membersBody?.members);
        const teamsOk = teamsRes.ok && Array.isArray(teamsBody?.teams);
        if (rowsOrder.current.take(place)) {
          setNumbers(rows);
          setLoadFailed(false);
          // A failed re-read keeps the last good list: an open dialog edits it.
          if (membersOk) {
            setMembers(staffOnly(membersBody.members));
            setMembersLoaded(true);
          }
          if (teamsOk) {
            setTeams(teamsBody.teams);
            setTeamsLoaded(true);
          }
        }
        return { rows, complete: membersOk && teamsOk };
      } catch (err) {
        setLoadFailed(true);
        if (!quiet) toast.error(failureWords(err, t('loadFailed')));
        return null;
      }
    },
    [t, failureWords]
  );

  /**
   * What a save changed: on the screen at once, then read back, since the
   * server may have changed more (the next default number, a team's people).
   */
  const showSaved = useCallback(
    (change: (rows: NumberRow[]) => NumberRow[]) => {
      rowsOrder.current.saved();
      setNumbers((prev) => prev && change(prev));
      void load(true);
    },
    [load]
  );

  /**
   * The figures, the sending rules and the number for automatic messages.
   * After a save the rules read before it no longer hold, also when they
   * cannot be read again.
   */
  const loadExtras = useCallback(async (afterSave = false) => {
    if (afterSave) extrasOrder.current.saved();
    const place = extrasOrder.current.ask();
    const [said, auto, activity] = await Promise.all([
      readExtra<RulesAnswer>('/api/whatsapp/routes'),
      readExtra<AutomationNumberResponse>('/api/staff-alerts/number'),
      readExtra<{ report?: TeamActivityReport }>(
        `/api/team-activity?range=today&tz=${encodeURIComponent(viewerZone())}`
      ),
    ]);
    if (!extrasOrder.current.take(place)) return;
    // What is set up stays as last read; figures of today would be out of date.
    setRules((last) =>
      said?.routes
        ? {
            routes: said.routes,
            shared: said.shared ?? null,
            ai_numbers: said.ai_numbers ?? null,
          }
        : afterSave
          ? null
          : last
    );
    if (auto) setAutomation(auto);
    setReport(activity?.report ?? null);
    setExtrasLoading(false);
  }, []);

  /**
   * Read the page again and ask the company numbers. Personal ones only on
   * `checkNow`: there can be one per person, and their stored status is
   * never more than five minutes old.
   */
  const refresh = useCallback(
    async (quiet = false) => {
      const loaded = await load(quiet);
      if (loaded) await check(splitNumbers(loaded.rows).company);
    },
    [load, check]
  );

  const checkNow = useCallback(async () => {
    void loadExtras();
    if (numbers) await check(numbers);
    // A gateway that says "linked" again also corrects the stored status.
    await load();
  }, [numbers, check, load, loadExtras]);

  /** Ask one number again; answers what its gateway said. */
  const recheck = useCallback(
    async (row: NumberRow): Promise<NumberCheck> => {
      const said = await check([row]);
      await load(true);
      return said[row.id];
    },
    [check, load]
  );

  useEffect(() => {
    // Quiet: a first read that fails is the page's own error, with Retry.
    void refresh(true);
    void loadExtras();
  }, [refresh, loadExtras]);

  const memberById = useMemo(
    () => new Map(members.map((m) => [m.user_id, m])),
    [members]
  );
  /** Null: not a member any more, or the member list could not be read. */
  const memberName = useCallback(
    (userId: string): string | null => {
      const m = memberById.get(userId);
      return m?.full_name || m?.email || null;
    },
    [memberById]
  );
  const nameOf = useCallback(
    (userId: string) => memberName(userId) ?? t('unknownMember'),
    [memberName, t]
  );
  /** A person who left or is deactivated cannot use a number. */
  const liveIds = useMemo(
    () =>
      new Set(members.filter((m) => !m.deactivated_at).map((m) => m.user_id)),
    [members]
  );
  const isLive = useCallback(
    (userId: string) => !membersLoaded || liveIds.has(userId),
    [membersLoaded, liveIds]
  );

  async function patch(
    row: NumberRow,
    change: NumberPatch,
    /** Fields only the server derives, to show without a reload. */
    derived: Partial<NumberRow> = {}
  ): Promise<PatchResult> {
    setBusyId(row.id);
    try {
      const res = await fetch(
        `/api/whatsapp/channels/${encodeURIComponent(row.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(change),
        }
      );
      const body = await res.json().catch(() => ({}));
      if (res.status === 409 && body?.code === 'access_changed') {
        invalidateNumberCaches();
        return 'changed';
      }
      if (!res.ok) {
        toast.error(body?.error || t('saveFailed'));
        // Re-read rather than trust what the page held: the server may
        // have applied part of the patch, or someone else's change.
        void load(true);
        return 'failed';
      }
      invalidateNumberCaches();
      showSaved((rows) =>
        rows.map((n) => {
          if (change.is_primary) {
            return { ...n, is_primary: n.id === row.id };
          }
          if (n.id !== row.id) return n;
          return {
            ...n,
            ...(change.label !== undefined ? { label: change.label } : {}),
            ...(change.note !== undefined ? { note: change.note } : {}),
            ...(change.member_ids !== undefined
              ? { member_ids: change.member_ids }
              : {}),
            ...(change.team_ids !== undefined
              ? { team_ids: change.team_ids }
              : {}),
            ...derived,
          };
        })
      );
      return 'saved';
    } catch {
      toast.error(t('saveFailed'));
      void load(true);
      return 'failed';
    } finally {
      setBusyId(null);
    }
  }

  /**
   * The note on the number for automatic messages: no session can read that
   * number, so it has a route of its own.
   */
  async function noteAutomation(note: string | null): Promise<boolean> {
    const saved = await setAutomationNote(note);
    if (!saved.ok) {
      toast.error(saved.status === 0 ? t('saveFailed') : saved.error);
      return false;
    }
    // A read asked before the save still holds the note as it was.
    extrasOrder.current.saved();
    setAutomation(saved.data);
    void loadExtras();
    return true;
  }

  return {
    /** Null until the first read. */
    numbers,
    loadFailed,
    load,
    showSaved,
    loadExtras,
    extrasLoading,
    refresh,
    members,
    membersLoaded,
    teams,
    teamsLoaded,
    liveIds,
    isLive,
    memberName,
    nameOf,
    checks,
    checking: checksRunning > 0,
    checkedAt,
    checkNow,
    recheck,
    routes: rules?.routes ?? null,
    /** The phones that share new work; null: they do not. */
    shared: rules?.shared ?? null,
    /** The numbers the AI answers on; null: one, as `routes` says. */
    aiNumbers: rules?.ai_numbers ?? null,
    report,
    automation,
    busyId,
    patch,
    noteAutomation,
  };
}

export type NumberHub = ReturnType<typeof useNumberHub>;
