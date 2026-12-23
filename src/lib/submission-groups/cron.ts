/**
 * Submission Groups housekeeping (module 018a), run from the automations
 * cron: pending 'out' rows older than 10 minutes are settled failed (once,
 * for every account), then the cases of Compass-created groups that have
 * none are opened, then what staff's phones heard in groups whose own number
 * is down is recorded (own-phones.ts), then per account: pending creates older
 * than 2 minutes are finished and the WhatsApp close of ENDED groups is retried.
 * A number that fails once (network, gateway error, revoked token) is left
 * alone for the rest of the run, so it cannot eat the budget of the others.
 * Only once every account has had those, groups due a membership check are
 * read (174), in a pass of their own with a budget of their own: that read
 * meets a gateway that may hang, and must never delay a create or a close.
 * The groups adapter is per account, so a service is built per account and
 * acts only on that account's rows. Never throws; returns counts.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { caseStore } from '@/lib/cases/server';

import { customerMembershipFrom } from './membership';
import { caseErrorText, openGroupCase } from './open-case';
import { sweepOwnPhones } from './own-phones';
import {
  failedLast,
  PENDING_CREATES_LIMIT,
  type SubmissionGroupService,
} from './service';
import { submissionGroupService, submissionGroupStore } from './server';
import type { SubmissionGroup, SubmissionGroupStore } from './store';
import { closeRemaining } from './wa-errors';
import { createWhapiGroupsApi, type ParticipantsApi } from './whapi-groups-api';

export const PENDING_CREATE_AGE_MS = 120_000;
export const STALE_PENDING_OUT_MS = 600_000;
/** No new account or group is started after this, so the run ends inside after(). */
export const CRON_BUDGET_MS = 45_000;
/**
 * Missing cases opened per run. A group younger than PENDING_CREATE_AGE_MS
 * is left to its own POST, whose body names the bank.
 */
export const CASE_OPENS_PER_RUN = 20;
/** How many groups without a case one run looks at: failing ones must not hide the rest. */
const CASE_LIST_LIMIT = 200;
/**
 * Groups whose case could not be opened, by this process. Kept in memory: a restart only lets them go first once.
 */
const failedCaseOpens = new Set<string>();
/** What staff's phones heard is recorded for so long per run; the next one goes on. */
export const OWN_PHONES_BUDGET_MS = 15_000;
/** Membership reads per account per run. The cron runs every 2 minutes per process. */
export const MEMBERSHIP_CHECKS_PER_RUN = 10;
/** No membership read starts after this, counted from the start of the pass. */
export const MEMBERSHIP_BUDGET_MS = 15_000;

export interface SubmissionGroupsCronResult {
  stalePendingFailed: number;
  /** 211: add-number attempts nobody settled, now failed 'unconfirmed'. */
  staleAddsFailed: number;
  /** Cases opened for Compass-created groups that had none. */
  casesOpened: number;
  /** Messages a staff phone brought in a group whose own number is down. */
  fromOwnPhones: number;
  accounts: number;
  created: number;
  createFailed: number;
  closed: number;
  closeFailed: number;
  membershipChecked: number;
  errors: string[];
}

type CronStore = Pick<
  SubmissionGroupStore,
  | 'listWithoutCase'
  | 'listPendingCreates'
  | 'listUnclosedEnded'
  | 'failStalePending'
  | 'sweepAddNumbers'
  | 'membershipAccounts'
  | 'membershipDue'
  | 'get'
  | 'contactConsent'
  | 'noteCustomerMembership'
>;
type CronService = Pick<
  SubmissionGroupService,
  'retryPending' | 'retryClose' | 'sendWelcomeIfDue'
>;

/** 211: an add-number attempt pending this long is settled 'unconfirmed'. */
export const STALE_ADD_SECONDS = 600;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface MembershipPass {
  spent: () => boolean;
  /** Numbers that failed in this run, here or in a create or close. */
  failedChannels: Set<string>;
  out: SubmissionGroupsCronResult;
}

/**
 * One account's due groups. A group with nothing to read (number disconnected,
 * or number, contact or WhatsApp group gone) is stamped 'unknown', or it would
 * stay first in line and block the account's other groups on every run. So is
 * a group whose read threw, which then backs off six hours like any other; its
 * number is left alone for the rest of the run, with nothing further stamped,
 * so those groups stay due. A database failure throws and ends this account.
 */
async function checkMembership(
  store: CronStore,
  api: ParticipantsApi,
  accountId: string,
  pass: MembershipPass
): Promise<void> {
  const due = await store.membershipDue(accountId, MEMBERSHIP_CHECKS_PER_RUN);
  for (const groupId of due) {
    if (pass.spent()) return;
    const group = await store.get(groupId);
    if (!group) continue;
    const { channelId, waGroupId } = group;
    if (channelId && pass.failedChannels.has(channelId)) continue;
    const phone = group.contactId
      ? (await store.contactConsent(group.contactId)).phone
      : null;
    let ids: string[] | null = null;
    if (phone && channelId && waGroupId) {
      try {
        ids = await api.getParticipants(channelId, waGroupId);
      } catch (err) {
        pass.failedChannels.add(channelId);
        pass.out.errors.push(`${accountId}: membership: ${errText(err)}`);
      }
    }
    await store.noteCustomerMembership(
      groupId,
      ids ? customerMembershipFrom(ids, [phone]) : 'unknown'
    );
    pass.out.membershipChecked++;
  }
}

/** A group somebody cannot be taken out of is tried again only this often. */
export const INCOMPLETE_RETRY_MS = 30 * 60_000;
const incompleteTried = new Map<string, number>();

export async function runSubmissionGroupsCron(
  admin: SupabaseClient,
  deps: {
    store?: CronStore;
    serviceFor?: (accountId: string) => CronService;
    participantsFor?: (accountId: string) => ParticipantsApi;
    openCase?: (accountId: string, groupId: string) => Promise<unknown>;
    ownPhones?: (spent: () => boolean) => Promise<number>;
    now?: () => number;
  } = {}
): Promise<SubmissionGroupsCronResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const out: SubmissionGroupsCronResult = {
    stalePendingFailed: 0,
    staleAddsFailed: 0,
    casesOpened: 0,
    fromOwnPhones: 0,
    accounts: 0,
    created: 0,
    createFailed: 0,
    closed: 0,
    closeFailed: 0,
    membershipChecked: 0,
    errors: [],
  };
  try {
    const store = deps.store ?? submissionGroupStore(admin);
    const serviceFor =
      deps.serviceFor ?? ((id: string) => submissionGroupService(id, admin));
    const participantsFor =
      deps.participantsFor ?? ((id: string) => createWhapiGroupsApi(admin, id));
    const openCase =
      deps.openCase ??
      ((accountId: string, groupId: string) =>
        openGroupCase(caseStore(accountId), groupId));
    const ownPhones =
      deps.ownPhones ??
      ((spent: () => boolean) => sweepOwnPhones(admin, spent));
    const overBudget = () => now() - started > CRON_BUDGET_MS;

    // First, so a sender that died no longer defers a close below.
    try {
      out.stalePendingFailed = (
        await store.failStalePending(STALE_PENDING_OUT_MS)
      ).length;
    } catch (err) {
      out.errors.push(`sweep: ${errText(err)}`);
    }
    // 211: an add that never settled (the route has 60 s; 10 min is safe).
    try {
      out.staleAddsFailed = await store.sweepAddNumbers(STALE_ADD_SECONDS);
    } catch (err) {
      out.errors.push(`add sweep: ${errText(err)}`);
    }

    // Before the creates: a new group's welcome message reads its case.
    // Bank, product and amount stay empty until Compass syncs the case.
    try {
      const bare = await store.listWithoutCase(
        new Date(started - PENDING_CREATE_AGE_MS),
        { limit: CASE_LIST_LIMIT }
      );
      const listed = new Set(bare.map((g) => g.id));
      for (const id of failedCaseOpens)
        if (!listed.has(id)) failedCaseOpens.delete(id);
      const queue = failedLast(bare, (g) => failedCaseOpens.has(g.id), started);
      for (const g of queue.slice(0, CASE_OPENS_PER_RUN)) {
        if (overBudget()) break;
        try {
          await openCase(g.accountId, g.id);
          out.casesOpened++;
          failedCaseOpens.delete(g.id);
        } catch (err) {
          failedCaseOpens.add(g.id);
          out.errors.push(`${g.id}: case: ${caseErrorText(err)}`);
        }
      }
    } catch (err) {
      out.errors.push(`cases: ${errText(err)}`);
    }

    const heardFrom = now();
    try {
      out.fromOwnPhones = await ownPhones(
        () => overBudget() || now() - heardFrom >= OWN_PHONES_BUDGET_MS
      );
    } catch (err) {
      out.errors.push(`own phones: ${errText(err)}`);
    }

    const pending = await store.listPendingCreates(
      new Date(started - PENDING_CREATE_AGE_MS),
      { limit: PENDING_CREATES_LIMIT }
    );
    const unclosed = await store.listUnclosedEnded({ limit: 200 });
    const failedChannels = new Set<string>();
    const accounts = new Map<
      string,
      { pending: boolean; close: SubmissionGroup[] }
    >();
    const slot = (id: string) => {
      let a = accounts.get(id);
      if (!a) accounts.set(id, (a = { pending: false, close: [] }));
      return a;
    };
    for (const g of pending) slot(g.accountId).pending = true;
    for (const g of failedLast(unclosed, (g) => !!g.waCloseError, started))
      slot(g.accountId).close.push(g);

    for (const [accountId, work] of accounts) {
      if (overBudget()) break;
      out.accounts++;
      let svc: CronService;
      try {
        svc = serviceFor(accountId);
      } catch (err) {
        out.errors.push(`${accountId}: ${errText(err)}`);
        continue;
      }
      if (work.pending) {
        try {
          const r = await svc.retryPending({
            accountId,
            olderThanMs: PENDING_CREATE_AGE_MS,
            spent: overBudget,
            failedChannels,
          });
          out.created += r.created.length;
          // Never throws; the case row exists by now (opened with the submission).
          for (const id of r.created) await svc.sendWelcomeIfDue(id);
          out.createFailed += r.failed.length;
        } catch (err) {
          out.errors.push(`${accountId}: ${errText(err)}`);
        }
      }
      for (const { id: groupId, channelId, waCloseError } of work.close) {
        if (overBudget()) break;
        if (channelId && failedChannels.has(channelId)) continue;
        // Each try is a read and up to two removals on the number.
        if (closeRemaining(waCloseError) !== null) {
          const last = incompleteTried.get(groupId);
          if (last !== undefined && started - last < INCOMPLETE_RETRY_MS)
            continue;
          incompleteTried.set(groupId, started);
        }
        try {
          const r = await svc.retryClose(groupId);
          if (channelId && r.numberDown) failedChannels.add(channelId);
          if (r.closed) out.closed++;
          else if (r.closeError) out.closeFailed++;
        } catch (err) {
          out.closeFailed++;
          out.errors.push(`${groupId}: ${errText(err)}`);
        }
      }
    }

    let membershipIds: string[] = [];
    try {
      membershipIds = await store.membershipAccounts();
    } catch (err) {
      out.errors.push(`membership: ${errText(err)}`);
    }
    const passStarted = now();
    const pass: MembershipPass = {
      spent: () => overBudget() || now() - passStarted >= MEMBERSHIP_BUDGET_MS,
      failedChannels,
      out,
    };
    for (const accountId of membershipIds) {
      if (pass.spent()) break;
      if (!accounts.has(accountId)) out.accounts++;
      try {
        await checkMembership(
          store,
          participantsFor(accountId),
          accountId,
          pass
        );
      } catch (err) {
        out.errors.push(`${accountId}: membership: ${errText(err)}`);
      }
    }
  } catch (err) {
    out.errors.push(errText(err));
  }
  return out;
}
