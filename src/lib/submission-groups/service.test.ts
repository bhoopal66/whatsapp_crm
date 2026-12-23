import { describe, expect, it, vi } from 'vitest';

import { WhapiError } from '@/lib/whatsapp/whapi-api';

import type { StaffLabel } from './rules';
import {
  SubmissionGroupChannelError,
  SubmissionGroupOwnNumberError,
  SubmissionGroupSendBlockedError,
  SubmissionGroupSendNotStoredError,
  SubmissionGroupSendUnconfirmedError,
  SubmissionGroupNotAttemptedError,
  SubmissionGroupSystemNotSentError,
  SubmissionGroupSendRefusedError,
  SubmissionGroupSentNotRecordedError,
  SubmissionGroupService,
  type SubmissionGroupServiceDeps,
  CLOSE_GIVE_UP_MS,
  MAX_CREATE_ATTEMPTS,
  unconfirmedCreate,
  type FoundGroup,
  type GroupMediaSend,
  type GroupStore,
  type GroupsApi,
  failedLast,
  isNumberFailure,
  SubmissionGroupCreateUnsettledError,
  SubmissionGroupNumberDisconnectedError,
  SubmissionGroupNumberUnableError,
  unconfirmedError,
} from './service';
import type {
  AddNumberBegin,
  ConsentAnswer,
  GroupMessage,
  SendStatus,
  SgMediaType,
  SgOutMedia,
  SubmissionGroup,
} from './store';
import { createRefusedText, NUMBER_DOWN_TEXT } from './wa-errors';
import {
  GROUP_PACE,
  SLOW_GROUP_PACE,
  waitingForPaceText,
  type GroupPace,
} from './pacing';

const ACC = 'acc-1';
const CH = 'ch-1';
const DAY = 86_400_000;

/** In-memory stand-in for the sg_* RPCs (the SQL itself is asserted by verify-submission-groups.sql). */
class FakeStore implements GroupStore {
  memberships: [string, string][] = [];
  async noteCustomerMembership(groupId: string, state: string) {
    this.memberships.push([groupId, state]);
    return true;
  }
  groups = new Map<string, SubmissionGroup>();
  claims = new Map<string, { token: string; until: number }>();
  access: {
    groupId: string;
    userId: string;
    label: StaffLabel;
    removed: boolean;
  }[] = [];
  messages: (GroupMessage & { groupId: string; systemKey?: string })[] = [];
  admins = new Set(['adam']);
  audit: { groupId: string; userId: string }[] = [];
  invites: { groupId: string; sent: boolean; error: string | null }[] = [];
  noteInviteFails = false;
  /** The clock `claimInvite` judges the cooldown by; tests set it to the service's. */
  claimNow = new Date();
  claimed = new Set<string>();
  claimCalls: { groupId: string; seconds: number }[] = [];
  /** Answers true once per group, like the SQL: a claim or a sent invite inside the window refuses. */
  async claimInvite(groupId: string, seconds: number) {
    this.claimCalls.push({ groupId, seconds });
    const g = this.groups.get(groupId);
    if (!g || g.status !== 'ACTIVE' || this.claimed.has(groupId)) return false;
    if (
      g.inviteSentAt &&
      this.claimNow.getTime() - g.inviteSentAt.getTime() < seconds * 1000
    )
      return false;
    this.claimed.add(groupId);
    return true;
  }
  private seq = 0;

  async open(i: Parameters<GroupStore['open']>[0]) {
    const found = await this.findByRef(i.accountId, i.submissionRef);
    if (found) return { groupId: found.id, created: false };
    const id = `g-${++this.seq}`;
    const now = new Date();
    this.groups.set(id, {
      id,
      accountId: i.accountId,
      submissionRef: i.submissionRef,
      contactId: i.contactId,
      channelId: i.channelId,
      waMode: i.waMode ?? 'group',
      subject: i.subject,
      coordinatorPhone: i.coordinatorPhone,
      coordinatorPhones: [...(i.coordinatorPhones ?? [])],
      status: 'ACTIVE',
      waGroupId: null,
      inviteLink: null,
      submissionStatus: null,
      createdAt: now,
      lastActivityAt: now,
      endedAt: null,
      endReason: null,
      waCreateError: null,
      waClosedAt: null,
      waCloseError: null,
      inviteSentAt: null,
      inviteSendError: null,
    });
    for (const a of i.access)
      this.access.push({ groupId: id, ...a, removed: false });
    return { groupId: id, created: true };
  }
  /** The row as it is read: with its create lease, lapsed or not. */
  private read(g: SubmissionGroup): SubmissionGroup {
    const until = this.claims.get(g.id)?.until;
    return { ...g, waCreateClaimedUntil: until ? new Date(until) : null };
  }
  async get(id: string) {
    const g = this.groups.get(id);
    return g ? this.read(g) : null;
  }
  rivals: { held: string[]; twin: boolean } = { held: [], twin: false };
  async adoptionRivals() {
    return this.rivals;
  }
  async findByRef(acc: string, ref: string) {
    const g = [...this.groups.values()].find(
      (x) => x.accountId === acc && x.submissionRef === ref
    );
    return g ? { ...g } : null;
  }
  async listPendingCreates(
    before: Date,
    o: { accountId?: string; limit?: number } = {}
  ) {
    return [...this.groups.values()]
      .filter(
        (g) =>
          g.status === 'ACTIVE' &&
          !g.waGroupId &&
          g.createdAt < before &&
          (!o.accountId || g.accountId === o.accountId)
      )
      .slice(0, o.limit ?? 50)
      .map((g) => this.read(g));
  }
  async openAccessLabel(groupId: string, userId: string) {
    return (
      this.access.find(
        (a) => a.groupId === groupId && a.userId === userId && !a.removed
      )?.label ?? null
    );
  }
  // 352: owner/admin user ids, as sg_resolve_role answers them unlisted.
  sendAdmins = new Map<string, 'owner' | 'admin'>();
  async sendLabel(groupId: string, userId: string) {
    return (
      (await this.openAccessLabel(groupId, userId)) ??
      (this.groups.get(groupId)?.status === 'ACTIVE'
        ? (this.sendAdmins.get(userId) ?? null)
        : null)
    );
  }
  async claimCreate(id: string, leaseMs: number, now?: Date) {
    const g = this.groups.get(id);
    const t = (now ?? new Date()).getTime();
    const c = this.claims.get(id);
    if (!g || g.status !== 'ACTIVE' || g.waGroupId || (c && c.until > t))
      return null;
    const token = `tok-${++this.seq}`;
    this.claims.set(id, { token, until: t + leaseMs });
    return token;
  }
  async releaseCreateClaim(id: string, token: string, error: string | null) {
    if (this.claims.get(id)?.token !== token) return false;
    this.claims.delete(id);
    // Like the SQL: no error given keeps the last one.
    if (error !== null) this.groups.get(id)!.waCreateError = error;
    return true;
  }
  moves: { id: string; to: string }[] = [];
  /** What sg_move_create does instead of moving. */
  moveHook: ((id: string, to: string) => boolean) | null = null;
  async moveCreate(id: string, token: string, to: string) {
    this.moves.push({ id, to });
    if (this.moveHook) return this.moveHook(id, to);
    const g = this.groups.get(id)!;
    if (
      g.waGroupId ||
      g.status !== 'ACTIVE' ||
      this.claims.get(id)?.token !== token
    )
      return false;
    g.channelId = to;
    return true;
  }
  /** 457: numbers whose pace has no slot left, and when the next opens; `paceError` makes the read fail. */
  paceFull = new Map<string, Date>();
  paceError: Error | null = null;
  slotAsks: { accountId: string; channelId: string }[] = [];
  /** The pace each slot was asked with. */
  paces: GroupPace[] = [];
  slotsTaken: string[] = [];
  slotsVoided: string[] = [];
  /** Numbers that are down, or linked lately; any other was linked long ago. */
  links = new Map<string, { down: boolean; since: Date | null }>();
  async numberLink(_accountId: string, channelId: string) {
    return this.links.get(channelId) ?? { down: false, since: null };
  }
  async takeCreateSlot(accountId: string, channelId: string, pace: GroupPace) {
    this.slotAsks.push({ accountId, channelId });
    this.paces.push(pace);
    if (this.paceError) throw this.paceError;
    const nextAt = this.paceFull.get(channelId);
    if (nextAt) return { ok: false as const, nextAt };
    const slot = `slot-${++this.seq}`;
    this.slotsTaken.push(slot);
    return { ok: true as const, slot };
  }
  async voidCreateSlot(slot: string) {
    this.slotsVoided.push(slot);
  }
  async attachWaGroup(
    id: string,
    wa: string,
    link: string | null,
    token: string
  ) {
    const g = this.groups.get(id)!;
    if (
      g.waGroupId ||
      g.status !== 'ACTIVE' ||
      this.claims.get(id)?.token !== token
    )
      return false;
    Object.assign(g, { waGroupId: wa, inviteLink: link, waCreateError: null });
    this.claims.delete(id);
    return true;
  }
  async beginSend(id: string, userId: string, body: string, prefixed: string) {
    const g = this.groups.get(id);
    if (!g || g.status !== 'ACTIVE' || !(await this.sendLabel(id, userId)))
      return null;
    const mid = String(++this.seq);
    this.messages.push({
      groupId: id,
      id: mid,
      direction: 'out',
      senderUserId: userId,
      senderWaId: null,
      senderKind: null,
      type: 'text',
      body,
      prefixedBody: prefixed,
      media: null,
      waMessageId: null,
      sendStatus: 'pending',
      postEnd: false,
      createdAt: new Date(),
      waTimestamp: null,
    });
    return mid;
  }
  async beginMediaSend(
    id: string,
    userId: string,
    type: SgMediaType,
    body: string,
    prefixed: string,
    media: SgOutMedia
  ) {
    const mid = await this.beginSend(id, userId, body, prefixed);
    if (mid === null) return null;
    Object.assign(
      this.messages.find((m) => m.id === mid)!,
      { type, media }
    );
    return mid;
  }
  /** 170: per group; absent = no hold (the SQL rule is asserted by verify-submission-group-system-messages). */
  holds = new Map<string, Date | (() => never)>();
  async closeHoldUntil(id: string) {
    const h = this.holds.get(id);
    if (typeof h === 'function') return h();
    return h ?? null;
  }
  async beginSystemSend(
    id: string,
    kind: 'welcome' | 'status_update',
    key: string,
    body: string
  ) {
    const g = this.groups.get(id);
    if (!g) return { refused: 'NOT_FOUND' as const };
    const dup = this.messages.find(
      (m) => m.groupId === id && m.systemKey === key
    );
    if (dup)
      return {
        refused: 'DUPLICATE' as const,
        id: dup.id,
        sendStatus: dup.sendStatus,
      };
    if (!g.waGroupId) return { refused: 'GROUP_NOT_READY' as const };
    if (g.status !== 'ACTIVE') return { refused: 'ENDED' as const };
    const mid = String(++this.seq);
    this.messages.push({
      groupId: id,
      id: mid,
      direction: 'out',
      senderUserId: null,
      senderWaId: null,
      senderKind: null,
      type: 'text',
      body,
      prefixedBody: body,
      media: null,
      waMessageId: null,
      sendStatus: 'pending',
      postEnd: false,
      createdAt: new Date(),
      waTimestamp: null,
      systemKind: kind,
      systemKey: key,
    });
    return { id: mid };
  }
  async settleSend(
    mid: string,
    status: Exclude<SendStatus, 'pending'>,
    wa: string | null = null
  ) {
    const m = this.messages.find((x) => x.id === mid);
    if (!m || m.sendStatus !== 'pending') return false;
    m.sendStatus = status;
    m.waMessageId = status === 'sent' ? wa : null;
    return true;
  }
  async sendState(mid: string) {
    const m = this.messages.find((x) => x.id === mid);
    return m ? { sendStatus: m.sendStatus, waMessageId: m.waMessageId } : null;
  }
  async end(id: string, reason: string) {
    const g = this.groups.get(id);
    if (!g || g.status !== 'ACTIVE') return false;
    Object.assign(g, {
      status: 'ENDED',
      endedAt: new Date(),
      endReason: reason,
    });
    for (const a of this.access) if (a.groupId === id) a.removed = true;
    return true;
  }
  async markWaClosed(id: string) {
    const g = this.groups.get(id)!;
    if (g.status !== 'ENDED' || g.waClosedAt) return false;
    Object.assign(g, { waClosedAt: new Date(), waCloseError: null });
    return true;
  }
  async recordWaCloseError(id: string, error: string) {
    this.groups.get(id)!.waCloseError = error;
    return true;
  }
  async countPendingOut(id: string) {
    return this.messages.filter(
      (m) => m.groupId === id && m.sendStatus === 'pending'
    ).length;
  }
  /** 211: what beginAddNumber answers, and every settle. */
  addBegin: AddNumberBegin = {
    ok: true,
    id: 'add-1',
    channelId: 'ch-x',
    waGroupId: 'wa-x@g.us',
    inviteLink: null,
  };
  addBegun: { groupId: string; userId: string; phone: string }[] = [];
  addSettles: { id: string; status: string; error: string | null }[] = [];
  addSettleFails = false;
  async beginAddNumber(groupId: string, userId: string, phone: string) {
    this.addBegun.push({ groupId, userId, phone });
    return this.addBegin;
  }
  async settleAddNumber(id: string, status: string, error: string | null) {
    if (this.addSettleFails) throw new Error('db down');
    this.addSettles.push({ id, status, error });
    return true;
  }
  async noteInvite(groupId: string, sent: boolean, error: string | null) {
    if (this.noteInviteFails) throw new Error('db down');
    this.invites.push({ groupId, sent, error });
    const g = this.groups.get(groupId);
    if (!g || g.status !== 'ACTIVE') return false;
    if (sent)
      Object.assign(g, { inviteSentAt: new Date(), inviteSendError: null });
    else g.inviteSendError = error;
    return true;
  }
  async failStalePending(olderThanMs: number, now?: Date) {
    const cut = (now ?? new Date()).getTime() - olderThanMs;
    const hit = this.messages.filter(
      (m) => m.sendStatus === 'pending' && m.createdAt.getTime() < cut
    );
    for (const m of hit) m.sendStatus = 'failed';
    return hit.map((m) => m.id);
  }
  async readArchive(
    id: string,
    userId: string,
    o: { now?: Date; windowDays: number }
  ) {
    const g = this.groups.get(id);
    if (!g || g.status !== 'ENDED') return { allowed: false } as const;
    const label = this.access.find(
      (a) => a.groupId === id && a.userId === userId
    )?.label;
    const t = (o.now ?? new Date()).getTime();
    const ok =
      this.admins.has(userId) ||
      ((label === 'coordinator' || label === 'team_lead') &&
        t < g.endedAt!.getTime() + o.windowDays * DAY);
    if (!ok) return { allowed: false } as const;
    this.audit.push({ groupId: id, userId });
    return {
      allowed: true,
      messages: this.messages.filter((m) => m.groupId === id),
    } as const;
  }
}

/** Records calls; `fail` makes the next call of a method throw; createGroup honours the idempotency key. */
class FakeApi implements GroupsApi {
  calls: { method: string; args: unknown[] }[] = [];
  fail = new Set<string>();
  byKey = new Map<string, string>();
  hook: (() => Promise<void>) | null = null;
  /** What createGroup answers: who WhatsApp refused, and the link when set. */
  refused: string[] = [];
  link: string | null | undefined = undefined;
  inviteError: Error | null = null;
  fetchedLink = 'https://chat.whatsapp.com/FETCHED';
  fetchLinkError: Error | null = null;
  private seq = 0;
  private maybeFail(m: string) {
    if (!this.fail.delete(m)) return;
    const err = new Error(`${m} failed`);
    // A create the gateway refused; `createError` is for any other outcome.
    throw m === 'createGroup' ? Object.assign(err, { status: 400 }) : err;
  }
  createError: Error | null = null;
  async createGroup(ch: string, parts: string[], subject: string, key: string) {
    this.calls.push({ method: 'createGroup', args: [ch, parts, subject, key] });
    if (this.hook) {
      const h = this.hook;
      this.hook = null;
      await h();
    }
    this.maybeFail('createGroup');
    if (this.createError) throw this.createError;
    const wa = this.byKey.get(key) ?? `wag-${++this.seq}@g.us`;
    this.byKey.set(key, wa);
    return {
      waGroupId: wa,
      inviteLink:
        this.link === undefined ? `https://chat.whatsapp.com/${wa}` : this.link,
      refused: this.refused,
    };
  }
  async sendInvite(ch: string, code: string, to: string) {
    this.calls.push({ method: 'sendInvite', args: [ch, code, to] });
    if (this.inviteError) throw this.inviteError;
  }
  addOutcome: 'added' | 'refused' = 'added';
  addError: Error | null = null;
  async addParticipant(ch: string, wa: string, phone: string) {
    this.calls.push({ method: 'addParticipant', args: [ch, wa, phone] });
    if (this.addError) throw this.addError;
    return this.addOutcome;
  }
  found: FoundGroup[] | Error = [];
  async findCreatedGroups(ch: string, subject: string, since: Date) {
    this.calls.push({
      method: 'findCreatedGroups',
      args: [ch, subject, since],
    });
    if (this.found instanceof Error) throw this.found;
    return this.found;
  }
  async getInviteLink(ch: string, wa: string) {
    this.calls.push({ method: 'getInviteLink', args: [ch, wa] });
    if (this.fetchLinkError) throw this.fetchLinkError;
    return this.fetchedLink;
  }
  async sendGroupText(
    ch: string,
    wa: string,
    text: string,
    mentions?: readonly string[]
  ) {
    this.calls.push({
      method: 'sendGroupText',
      args: mentions ? [ch, wa, text, mentions] : [ch, wa, text],
    });
    if (this.hook) {
      const h = this.hook;
      this.hook = null;
      await h();
    }
    this.maybeFail('sendGroupText');
    return { waMessageId: `wamid-${++this.seq}` };
  }
  async sendGroupMedia(ch: string, wa: string, media: GroupMediaSend) {
    this.calls.push({ method: 'sendGroupMedia', args: [ch, wa, media] });
    this.maybeFail('sendGroupMedia');
    return { waMessageId: `wamid-${++this.seq}` };
  }
  /** `leaveAnyway` of each close, beside `calls`. */
  leaveAnyway: boolean[] = [];
  async closeGroup(ch: string, wa: string, opts?: { leaveAnyway?: boolean }) {
    this.calls.push({ method: 'closeGroup', args: [ch, wa] });
    this.leaveAnyway.push(opts?.leaveAnyway ?? false);
    this.maybeFail('closeGroup');
  }
  of(m: string) {
    return this.calls.filter((c) => c.method === m);
  }
}

const NAMES: Record<string, string> = {
  ali: 'Ali',
  noor: 'Noor',
  sara: 'Sara',
  adam: 'Adam',
  eve: 'Eve',
};
const ACCESS = [
  { userId: 'ali', label: 'agent' as const },
  { userId: 'noor', label: 'coordinator' as const },
  { userId: 'sara', label: 'team_lead' as const },
];

function setup(
  o: {
    now?: () => Date;
    store?: FakeStore;
    api?: FakeApi;
    welcomeDetails?: SubmissionGroupServiceDeps['welcomeDetails'];
    logger?: SubmissionGroupServiceDeps['logger'];
    staffNumberJoined?: SubmissionGroupServiceDeps['staffNumberJoined'];
    createTurn?: SubmissionGroupServiceDeps['createTurn'];
    standInNumber?: SubmissionGroupServiceDeps['standInNumber'];
    ownNumber?: SubmissionGroupServiceDeps['ownNumber'];
  } = {}
) {
  const store = o.store ?? new FakeStore();
  const api = o.api ?? new FakeApi();
  const consent: { answer: ConsentAnswer; asked: number; error?: Error } = {
    answer: { allowed: true, phone: '971500000001' },
    asked: 0,
  };
  const svc = new SubmissionGroupService({
    store,
    api,
    consent: async () => {
      consent.asked++;
      if (consent.error) throw consent.error;
      return consent.answer;
    },
    displayName: async (u) => NAMES[u] ?? null,
    logger: o.logger ?? { warn: () => {} },
    ...(o.welcomeDetails ? { welcomeDetails: o.welcomeDetails } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.staffNumberJoined ? { staffNumberJoined: o.staffNumberJoined } : {}),
    ...(o.ownNumber ? { ownNumber: o.ownNumber } : {}),
    ...(o.createTurn ? { createTurn: o.createTurn } : {}),
    ...(o.standInNumber ? { standInNumber: o.standInNumber } : {}),
  });
  const open = (
    ref = 'S-1',
    coordinatorPhone: string | null = null,
    coordinatorPhones?: string[]
  ) =>
    svc.openForSubmission({
      accountId: ACC,
      submissionRef: ref,
      contactId: 'c-1',
      channelId: CH,
      subject: `Case ${ref}`,
      coordinatorPhone,
      coordinatorPhones,
      access: ACCESS,
      keyId: null,
      customerName: null,
    });
  return { store, api, svc, consent, open };
}

const opened = async (s: ReturnType<typeof setup>, ref = 'S-1') => {
  const r = await s.open(ref);
  if (r.consentRequired) throw new Error('unexpected consentRequired');
  return r.group;
};
const due = (groupId: string) => ({
  groupId,
  status: 'funded',
  lastActivityAt: new Date(),
  idleDays: null,
  now: new Date(),
});

describe('SubmissionGroupService.openForSubmission', () => {
  it('creates once on the hosting number with customer + coordinator phone; a repeat returns the same group', async () => {
    const s = setup();
    const r = await s.open('S-1', '971500000009');
    expect(r).toMatchObject({ consentRequired: false, created: true });
    const g = r.consentRequired ? null : r.group;
    expect(g).toMatchObject({ channelId: CH, status: 'ACTIVE' });
    expect(g!.waGroupId).toMatch(/@g\.us$/);
    expect(s.api.of('createGroup')).toEqual([
      {
        method: 'createGroup',
        args: [CH, ['971500000001', '971500000009'], 'Case S-1', g!.id],
      },
    ]);
    const again = await s.open('S-1');
    expect(again).toMatchObject({ created: false, group: { id: g!.id } });
    expect(s.api.of('createGroup')).toHaveLength(1);
    expect(s.store.groups.size).toBe(1);
  });

  it("adds the row's coordinator numbers after the customer, in the stored order (142)", async () => {
    const s = setup();
    const r = await s.open('S-1', '971500000009', [
      '971500000009',
      '971500000007',
      '971500000008',
    ]);
    const g = r.consentRequired ? null : r.group;
    expect(s.api.of('createGroup')).toEqual([
      {
        method: 'createGroup',
        args: [
          CH,
          ['971500000001', '971500000009', '971500000007', '971500000008'],
          'Case S-1',
          g!.id,
        ],
      },
    ]);
  });

  it('never re-adds coordinator_phone beside a full 142 list, nor the customer in + form (142)', async () => {
    const s = setup();
    s.consent.answer = { allowed: true, phone: '+971500000001' };
    const five = [2, 3, 4, 5, 6].map((n) => `97150000000${n}`);
    const r = await s.open('S-1', '971500000009', five);
    const g = r.consentRequired ? null : r.group;
    expect(s.api.of('createGroup')[0].args[1]).toEqual([
      '+971500000001',
      ...five,
    ]);
    expect(g).toBeTruthy();
    const old = setup();
    old.consent.answer = { allowed: true, phone: '+971500000001' };
    await old.open('S-2', '971500000001');
    expect(old.api.of('createGroup')[0].args[1]).toEqual(['+971500000001']);
  });

  it('records nothing after a clean create, absent when refused', async () => {
    const phone = '+971500000001';
    const s = setup();
    s.consent.answer = { allowed: true, phone };
    await s.open('S-1', '971500000009');
    expect(s.store.memberships).toEqual([]);
    const no = setup();
    no.consent.answer = { allowed: true, phone };
    const real = no.api.createGroup.bind(no.api);
    no.api.createGroup = async (...a: Parameters<typeof real>) => ({
      ...(await real(...a)),
      refused: ['971500000001'],
    });
    const n = await no.open('S-2', '971500000009');
    expect(no.store.memberships).toEqual([
      [n.consentRequired ? '' : n.group.id, 'absent'],
    ]);
  });

  it('consent refused: no row and no gateway call', async () => {
    const s = setup();
    s.consent.answer = { allowed: false, phone: '1', reason: 'opted_out' };
    expect(await s.open()).toEqual({
      consentRequired: true,
      group: null,
      inviteLink: null,
    });
    expect(s.store.groups.size).toBe(0);
    expect(s.api.calls).toEqual([]);
  });

  it('pending → retry finishes it: one row, one WhatsApp group, the error recorded then cleared', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow(/createGroup failed/);
    const [pending] = [...s.store.groups.values()];
    expect(pending).toMatchObject({
      waGroupId: null,
      waCreateError: 'createGroup failed',
    });
    expect(s.store.claims.size).toBe(0); // released, not left to expire
    const r = await s.open();
    expect(r).toMatchObject({ group: { id: pending.id, waCreateError: null } });
    expect(s.store.groups.get(pending.id)!.waGroupId).toMatch(/@g\.us/);
    expect(s.api.of('createGroup')).toHaveLength(2);
  });

  it('consent re-checked by the claim holder before createGroup: withdrawn after a failed create → consentRequired, no second call', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    s.consent.answer = {
      allowed: false,
      phone: null,
      reason: 'do_not_contact',
    };
    expect(await s.open()).toMatchObject({ consentRequired: true });
    expect(s.api.of('createGroup')).toHaveLength(1);
    expect(s.store.claims.size).toBe(0);
  });

  it('a waiting create refused by consent says why, and is created once it changes', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    g.waCreateError = null;
    s.consent.answer = { allowed: false, phone: '1', reason: 'opted_out' };
    expect(await s.svc.retryOne(g.id)).toMatchObject({ consentRequired: true });
    expect(g.waCreateError).toBe(createRefusedText('opted_out'));
    expect(s.api.of('createGroup')).toHaveLength(1);
    s.api.fail.delete('createGroup');
    s.consent.answer = { allowed: true, phone: '+971500000001' };
    expect(await s.svc.retryOne(g.id)).toMatchObject({
      consentRequired: false,
      group: { waGroupId: expect.any(String) },
    });
  });

  it('a consent refusal keeps the unconfirmed count in front of its reason', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    const prior = { attempts: 3, at: new Date('2026-11-20T10:00:00.000Z') };
    g.waCreateError = unconfirmedError(prior, 'timed out');
    s.consent.answer = { allowed: false, phone: '1', reason: 'do_not_contact' };
    expect(await s.open()).toMatchObject({ consentRequired: true });
    expect(g.waCreateError).toBe(
      unconfirmedError(prior, createRefusedText('do_not_contact'))
    );
    expect(s.api.of('createGroup')).toHaveLength(1);
  });

  it('claim held by another caller: no gateway call, the pending group is returned; after expiry one more create', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    expect(await s.store.claimCreate(g.id, 120_000)).not.toBeNull();
    expect(await s.open()).toMatchObject({
      inviteLink: null,
      group: { id: g.id, waGroupId: null },
    });
    expect(s.api.of('createGroup')).toHaveLength(1);
    const later = setup({
      store: s.store,
      api: s.api,
      now: () => new Date(Date.now() + 121_000),
    });
    const r = await later.open();
    expect(s.api.of('createGroup')).toHaveLength(2);
    expect(r).toMatchObject({ group: { waGroupId: expect.any(String) } });
  });

  it('orphan: the loser whose created id differs from the stored one closes its own group; the same id stays open', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    // While A is inside createGroup, its lease lapses and B attaches a different group.
    s.api.hook = async () => {
      const tb = await s.store.claimCreate(
        g.id,
        120_000,
        new Date(Date.now() + 121_000)
      );
      await s.store.attachWaGroup(g.id, 'wag-winner@g.us', null, tb!);
    };
    const r = await s.open();
    expect(r).toMatchObject({ group: { waGroupId: 'wag-winner@g.us' } });
    const closed = s.api.of('closeGroup').map((c) => c.args[1]);
    expect(closed).toHaveLength(1);
    expect(closed[0]).not.toBe('wag-winner@g.us');

    // The row stores the very id we got back (an attach that landed): nothing is closed.
    const t = setup();
    t.api.fail.add('createGroup');
    await expect(t.open('S-2')).rejects.toThrow();
    const [h] = [...t.store.groups.values()];
    t.api.byKey.set(h.id, 'wag-same@g.us');
    t.api.hook = async () => {
      const tb = await t.store.claimCreate(
        h.id,
        120_000,
        new Date(Date.now() + 121_000)
      );
      await t.store.attachWaGroup(h.id, 'wag-same@g.us', null, tb!);
    };
    await t.open('S-2');
    expect(t.api.of('closeGroup')).toEqual([]);
  });

  it('orphan: a lost claim on a still-pending row keeps our group open, for the new holder to adopt', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    // While A is inside createGroup, B takes the lapsed lease but has not attached anything yet.
    s.api.hook = async () => {
      await s.store.claimCreate(g.id, 120_000, new Date(Date.now() + 121_000));
    };
    const r = await s.open();
    expect(s.store.groups.get(g.id)!.waGroupId).toBeNull();
    expect(s.api.of('closeGroup')).toEqual([]);
    expect(r).toMatchObject({ group: { waGroupId: null } });
  });

  it('orphan: an attach that throws on a still-pending row keeps our group open, for the next attempt to adopt', async () => {
    const s = setup();
    s.store.attachWaGroup = async () => {
      throw new Error('attach: connection reset');
    };
    await expect(s.open()).rejects.toThrow(/attach/);
    const [g] = [...s.store.groups.values()];
    expect(g.waGroupId).toBeNull();
    expect(s.api.of('closeGroup')).toEqual([]);
  });

  describe('after an unconfirmed create', () => {
    const CUSTOMER = '971500000001';
    /** A row whose first create timed out, seen three minutes later. */
    async function timedOut() {
      const t = { ms: Date.now() };
      const s = setup({ now: () => new Date(t.ms) });
      s.api.createError = Object.assign(new Error('timed out'), {
        status: 503,
      });
      await expect(s.open()).rejects.toThrow('timed out');
      const [g] = [...s.store.groups.values()];
      t.ms += 180_000;
      const found = (o: Partial<FoundGroup> = {}): FoundGroup => ({
        waGroupId: 'wag-lost@g.us',
        owned: true,
        createdAt: new Date(g.createdAt.getTime() + 2_000),
        others: [CUSTOMER],
        ...o,
      });
      const creates = () => s.api.of('createGroup').length;
      return { ...s, g, t, found, creates };
    }

    it('counts the attempt in the error; the next one adopts the group instead of making a second', async () => {
      const s = await timedOut();
      expect(unconfirmedCreate(s.g.waCreateError)?.attempts).toBe(1);
      s.api.found = [s.found()];
      expect(await s.open()).toMatchObject({
        group: { waGroupId: 'wag-lost@g.us', waCreateError: null },
        refusedParticipants: [],
      });
      expect(s.creates()).toBe(1);
      expect(s.store.groups.get(s.g.id)!.waGroupId).toBe('wag-lost@g.us');
      expect(s.api.of('findCreatedGroups')[0].args.slice(0, 2)).toEqual([
        CH,
        'Case S-1',
      ]);
    });

    it('creates again only once a whole list held no match, and not right after the failure', async () => {
      const s = await timedOut();
      s.t.ms -= 120_000;
      await expect(s.open()).rejects.toThrow(/waiting/);
      expect(s.creates()).toBe(1);
      s.t.ms += 120_000;
      s.api.createError = null;
      expect(await s.open()).toMatchObject({
        group: { waGroupId: expect.any(String) },
      });
      expect(s.creates()).toBe(2);
    });

    it('a list that could not be read creates nothing and uses up no attempt', async () => {
      const s = await timedOut();
      s.api.found = new Error('list failed');
      await expect(s.open()).rejects.toThrow('list failed');
      expect(s.creates()).toBe(1);
      expect(unconfirmedCreate(s.g.waCreateError)?.attempts).toBe(1);
      expect(s.store.claims.size).toBe(0);
    });

    it('neither adopts nor creates when the group may be another', async () => {
      for (const arrange of [
        (s: Awaited<ReturnType<typeof timedOut>>) =>
          void (s.api.found = [s.found(), s.found({ waGroupId: 'b@g.us' })]),
        (s: Awaited<ReturnType<typeof timedOut>>) => {
          s.api.found = [s.found()];
          s.store.rivals = { held: [], twin: true };
        },
        (s: Awaited<ReturnType<typeof timedOut>>) =>
          void (s.api.found = [s.found({ createdAt: null })]),
        // Our number cannot be told in it: it may be our own earlier group.
        (s: Awaited<ReturnType<typeof timedOut>>) =>
          void (s.api.found = [s.found({ owned: false, ownerUnknown: true })]),
        (s: Awaited<ReturnType<typeof timedOut>>) =>
          void (s.api.found = [
            s.found({ createdAt: new Date(s.g.createdAt.getTime() - 60_000) }),
          ]),
        (s: Awaited<ReturnType<typeof timedOut>>) =>
          void (s.api.found = [
            s.found({ others: [CUSTOMER, '971599999999'] }),
          ]),
      ]) {
        const s = await timedOut();
        arrange(s);
        await expect(s.open()).rejects.toThrow(/WhatsApp group/);
        expect(s.store.groups.get(s.g.id)!.waGroupId).toBeNull();
        expect(s.creates()).toBe(1);
        expect(unconfirmedCreate(s.g.waCreateError)?.attempts).toBe(2);
      }
    });

    it('a stranger’s same-named group is never adopted and never blocks', async () => {
      const stranger = (s: Awaited<ReturnType<typeof timedOut>>) =>
        s.found({ waGroupId: 'theirs@g.us', owned: false });
      // Alone: nothing of ours, so a new group is made.
      const a = await timedOut();
      a.api.createError = null;
      a.api.found = [stranger(a)];
      await a.open();
      expect(a.creates()).toBe(2);
      expect(a.store.groups.get(a.g.id)!.waGroupId).not.toBe('theirs@g.us');
      // Beside ours: ours is adopted.
      const b = await timedOut();
      b.api.found = [stranger(b), b.found()];
      await b.open();
      expect(b.creates()).toBe(1);
      expect(b.store.groups.get(b.g.id)!.waGroupId).toBe('wag-lost@g.us');
    });

    it("another submission's group of the same name is not a match", async () => {
      const s = await timedOut();
      s.api.createError = null;
      s.api.found = [s.found()];
      s.store.rivals = { held: ['wag-lost@g.us'], twin: false };
      const r = await s.open();
      expect(r).toMatchObject({ group: { waGroupId: expect.any(String) } });
      expect(s.store.groups.get(s.g.id)!.waGroupId).not.toBe('wag-lost@g.us');
    });

    it('a claim that lapsed while creating counts as unconfirmed and is adopted', async () => {
      const t = { ms: Date.now() };
      const s = setup({ now: () => new Date(t.ms) });
      s.store.attachWaGroup = async () => {
        throw new Error('restart');
      };
      await expect(s.open()).rejects.toThrow('restart');
      const [g] = [...s.store.groups.values()];
      delete (s.store as Partial<FakeStore>).attachWaGroup;
      t.ms += 121_000;
      s.api.found = [
        {
          waGroupId: 'wag-lost@g.us',
          owned: true,
          createdAt: new Date(t.ms),
          others: [],
        },
      ];
      expect(await s.open()).toMatchObject({
        group: { waGroupId: 'wag-lost@g.us' },
        // Not among its members: invited, as a refused customer is.
        refusedParticipants: [CUSTOMER],
      });
      expect(s.api.of('createGroup')).toHaveLength(1);
      expect(s.store.groups.get(g.id)!.waGroupId).toBe('wag-lost@g.us');
    });

    it('stops after the last attempt with the reason kept; only a person goes on, after the lookup', async () => {
      const s = await timedOut();
      for (let n = 2; n <= MAX_CREATE_ATTEMPTS; n++) {
        await expect(s.open()).rejects.toThrow('timed out');
        s.t.ms += 180_000;
      }
      expect(s.creates()).toBe(MAX_CREATE_ATTEMPTS);
      expect(s.g.waCreateError).toMatch(
        /^Stopped after 5 attempts.*timed out$/
      );
      expect(await s.open()).toMatchObject({ group: { waGroupId: null } });
      expect(s.creates()).toBe(MAX_CREATE_ATTEMPTS);
      const lookups = s.api.of('findCreatedGroups').length;
      s.api.createError = null;
      await s.svc.retryOne(s.g.id);
      expect(s.api.of('findCreatedGroups')).toHaveLength(lookups + 1);
      expect(s.store.groups.get(s.g.id)!.waGroupId).not.toBeNull();
    });

    it('a definite refusal is retried as before: no lookup, no count', async () => {
      const s = setup();
      s.api.createError = Object.assign(new Error('bad'), { status: 400 });
      await expect(s.open()).rejects.toThrow('bad');
      const [g] = [...s.store.groups.values()];
      expect(g.waCreateError).toBe('bad');
      s.api.createError = null;
      await s.open();
      expect(s.api.of('findCreatedGroups')).toEqual([]);
    });
  });

  it('retryPending finishes groups older than the threshold and reports per group', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    expect(
      await s.svc.retryPending({ accountId: ACC, olderThanMs: 60_000 })
    ).toMatchObject({
      attempted: 0,
    });
    g.createdAt = new Date(Date.now() - 120_000);
    const r = await s.svc.retryPending({ accountId: ACC, olderThanMs: 60_000 });
    expect(r).toEqual({
      attempted: 1,
      created: [g.id],
      consentRequired: [],
      failed: [],
    });
    expect(s.store.groups.get(g.id)!.waGroupId).not.toBeNull();
  });

  describe('one bad number in the cron (retryPending)', () => {
    /** Three old pending groups: two on the first number, one on another. */
    const three = async () => {
      const s = setup();
      s.api.createError = Object.assign(new Error('bad'), { status: 400 });
      for (const ref of ['R1', 'R2', 'R3'])
        await expect(s.open(ref)).rejects.toThrow();
      s.api.createError = null;
      const rows = [...s.store.groups.values()];
      for (const g of rows) {
        g.createdAt = new Date(Date.now() - 120_000);
        g.waCreateError = null;
      }
      rows[2].channelId = 'other-number';
      s.api.calls = [];
      return { s, rows };
    };
    const input = { accountId: ACC, olderThanMs: 60_000 };

    it('skips the number after its first connection failure', async () => {
      const { s, rows } = await three();
      s.api.createError = Object.assign(new Error('timed out'), {
        status: 503,
      });
      const failedChannels = new Set<string>();
      const r = await s.svc.retryPending({ ...input, failedChannels });
      expect(s.api.of('createGroup')).toHaveLength(2);
      expect(r).toMatchObject({ attempted: 2, created: [] });
      expect(r.failed.map((f) => f.groupId)).toEqual([rows[0].id, rows[2].id]);
      expect([...failedChannels]).toEqual([rows[0].channelId, 'other-number']);
    });

    it('leaves a number that already failed in this run alone', async () => {
      const { s, rows } = await three();
      const r = await s.svc.retryPending({
        ...input,
        failedChannels: new Set([rows[0].channelId!]),
      });
      expect(r).toMatchObject({ attempted: 1, created: [rows[2].id] });
    });

    it('a refused group says nothing about its number', async () => {
      const { s } = await three();
      s.api.createError = Object.assign(new Error('bad'), { status: 400 });
      const failedChannels = new Set<string>();
      await s.svc.retryPending({ ...input, failedChannels });
      expect(s.api.of('createGroup')).toHaveLength(3);
      expect(failedChannels.size).toBe(0);
    });

    it('starts nothing once the budget is spent', async () => {
      const { s } = await three();
      let left = 1;
      const r = await s.svc.retryPending({ ...input, spent: () => left-- < 1 });
      expect(r.attempted).toBe(1);
      expect(s.api.of('createGroup')).toHaveLength(1);
    });
  });

  describe('a waiting group whose number is down (441)', () => {
    const OTHER = 'ch-2';
    /** `down` numbers hand their groups to the first of `up` that has not failed. */
    const standing = (down = [CH], up = [OTHER], now?: () => Date) =>
      setup({
        now,
        standInNumber: async (g, failed) =>
          down.includes(g.channelId!)
            ? (up.find((id) => !failed.has(id)) ?? null)
            : null,
      });
    const createdOn = (s: ReturnType<typeof setup>) =>
      s.api.of('createGroup').map((c) => c.args[0]);
    const status = (n: number) =>
      Object.assign(new Error(`http ${n}`), { status: n });

    it('is made on another number in the same attempt, invite included', async () => {
      const s = standing();
      s.api.refused = ['971500000001'];
      s.api.link = 'https://chat.whatsapp.com/AbCdEf1234567890';
      const r = await s.open();
      expect(r).toMatchObject({
        inviteSent: true,
        group: { channelId: OTHER, waGroupId: expect.any(String) },
      });
      expect(createdOn(s)).toEqual([OTHER]);
      expect(s.api.of('sendInvite')[0].args[0]).toBe(OTHER);
      expect([...s.store.groups.values()][0].channelId).toBe(OTHER);
    });

    it('is closed on the new number when it cannot be saved', async () => {
      const s = standing();
      s.api.hook = async () => {
        const [g] = [...s.store.groups.values()];
        await s.store.end(g.id, 'x');
      };
      await s.open();
      expect(s.api.of('closeGroup').map((c) => c.args[0])).toEqual([OTHER]);
    });

    it('stays when there is no other number', async () => {
      const s = standing([CH], []);
      await s.open();
      expect(s.store.moves).toEqual([]);
      expect(createdOn(s)).toEqual([CH]);
    });

    it.each([
      ['refuses', () => false],
      [
        'throws',
        () => {
          throw new Error('no function sg_move_create');
        },
      ],
    ])('goes on with the old number when the move %s', async (_, hook) => {
      const s = standing();
      s.store.moveHook = hook;
      expect(await s.open()).toMatchObject({ group: { channelId: CH } });
      expect(s.store.moves).toHaveLength(1);
      expect(createdOn(s)).toEqual([CH]);
    });

    it('a move whose answer was lost is followed', async () => {
      const s = standing();
      s.store.moveHook = (id, to) => {
        s.store.groups.get(id)!.channelId = to;
        throw new Error('timed out');
      };
      expect(await s.open()).toMatchObject({ group: { channelId: OTHER } });
      expect(createdOn(s)).toEqual([OTHER]);
    });

    it('goes on with the old number when the other ones cannot be read', async () => {
      const s = setup({
        standInNumber: async () => {
          throw new Error('db down');
        },
      });
      await s.open();
      expect(createdOn(s)).toEqual([CH]);
    });

    it('never moves after an unconfirmed attempt', async () => {
      const t = { ms: Date.now() };
      const down: string[] = [];
      const s = standing(down, [OTHER], () => new Date(t.ms));
      s.api.createError = status(503);
      await expect(s.open()).rejects.toThrow('http 503');
      s.api.createError = null;
      down.push(CH);
      t.ms += 180_000;
      await s.open();
      expect(s.store.moves).toEqual([]);
      expect(s.api.of('findCreatedGroups')[0].args[0]).toBe(CH);
      expect(createdOn(s)).toEqual([CH, CH]);
    });

    it('never moves when the last attempt died before it could say so', async () => {
      const t = { ms: Date.now() };
      const s = standing([CH], [OTHER], () => new Date(t.ms));
      const { groupId } = await s.store.open({
        accountId: ACC,
        submissionRef: 'S-1',
        contactId: 'c-1',
        channelId: CH,
        subject: 'Case S-1',
        coordinatorPhone: null,
        access: ACCESS,
        keyId: null,
        customerName: null,
      });
      await s.store.claimCreate(groupId, 120_000, new Date(t.ms));
      t.ms += 300_000;
      await s.open();
      expect(s.store.moves).toEqual([]);
      expect(createdOn(s)).toEqual([CH]);
    });

    it('a group another attempt moved meanwhile is looked for on its new number', async () => {
      const t = { ms: Date.now() };
      const s = setup({ now: () => new Date(t.ms) });
      s.api.createError = status(400);
      await expect(s.open()).rejects.toThrow();
      s.api.createError = null;
      const [g] = [...s.store.groups.values()];
      const stale = { ...g, createdAt: new Date(t.ms - 600_000) };
      s.store.listPendingCreates = async () => [stale];
      Object.assign(g, {
        channelId: OTHER,
        waCreateError: unconfirmedError(
          { attempts: 1, at: new Date(t.ms - 300_000) },
          'x'
        ),
      });
      await s.svc.retryPending({ accountId: ACC, olderThanMs: 60_000 });
      expect(s.api.of('findCreatedGroups')[0].args[0]).toBe(OTHER);
      expect(createdOn(s)).toEqual([CH, OTHER]);
    });

    describe('in the cron', () => {
      const input = { accountId: ACC, olderThanMs: 60_000 };
      const waiting = async (
        s: ReturnType<typeof setup>,
        refs: string[],
        channelId = CH
      ) => {
        for (const ref of refs) {
          const { groupId } = await s.store.open({
            accountId: ACC,
            submissionRef: ref,
            contactId: 'c-1',
            channelId,
            subject: `Case ${ref}`,
            coordinatorPhone: null,
            access: ACCESS,
            keyId: null,
            customerName: null,
          });
          s.store.groups.get(groupId)!.createdAt = new Date(
            Date.now() - 120_000
          );
        }
      };

      it('moves a group although its old number failed in this run', async () => {
        const s = standing();
        await waiting(s, ['R1', 'R2']);
        const r = await s.svc.retryPending({
          ...input,
          failedChannels: new Set([CH]),
        });
        expect(r.created).toHaveLength(2);
        expect(createdOn(s)).toEqual([OTHER, OTHER]);
      });

      it('marks the number that failed, not the old one, and calls it no more', async () => {
        const s = standing([CH], [OTHER]);
        await waiting(s, ['R1', 'R2']);
        await waiting(s, ['R3'], OTHER);
        s.api.createError = status(503);
        const failedChannels = new Set<string>();
        await s.svc.retryPending({ ...input, failedChannels });
        // R1 fails on the other number, R2 then has nowhere to go but its own, R3 is skipped.
        expect(createdOn(s)).toEqual([OTHER, CH]);
        expect([...failedChannels]).toEqual([OTHER, CH]);
      });

      it('calls no failed number when the other one is gone by the time it is claimed', async () => {
        let asked = 0;
        const s = setup({
          standInNumber: async () => (asked++ === 0 ? OTHER : null),
        });
        await waiting(s, ['R1']);
        const r = await s.svc.retryPending({
          ...input,
          failedChannels: new Set([CH]),
        });
        expect(r).toMatchObject({ created: [], failed: [] });
        expect(createdOn(s)).toEqual([]);
        expect(s.store.claims.size).toBe(0);
      });

      it('leaves an unconfirmed group on a failed number alone', async () => {
        const s = standing();
        await waiting(s, ['R1']);
        [...s.store.groups.values()][0].waCreateError = unconfirmedError(
          { attempts: 1, at: new Date(0) },
          'x'
        );
        const r = await s.svc.retryPending({
          ...input,
          failedChannels: new Set([CH]),
        });
        expect(r.attempted).toBe(0);
        expect(s.api.calls).toEqual([]);
      });
    });
  });

  it('isNumberFailure: the number, not one group, and never an unsettled create', () => {
    const st = (status: number) => Object.assign(new Error('x'), { status });
    expect([401, 500, 502, 503].every((n) => isNumberFailure(st(n)))).toBe(
      true
    );
    expect([400, 403, 404, 409, 429].some((n) => isNumberFailure(st(n)))).toBe(
      false
    );
    expect(
      isNumberFailure(new SubmissionGroupCreateUnsettledError('', true))
    ).toBe(false);
    expect(
      isNumberFailure(new SubmissionGroupNumberUnableError(st(403), true))
    ).toBe(true);
    // Whapi's answer while no phone is linked.
    const unlinked = 'need channel authorization for create group';
    expect(
      isNumberFailure(Object.assign(new Error(unlinked), { status: 409 }))
    ).toBe(true);
    expect(isNumberFailure(new Error('db down'))).toBe(false);
  });

  it('failedLast: new work first, and another of the failed ones first each run', () => {
    const rows = ['a!', 'b', 'c!', 'd'];
    const failed = (r: string) => r.endsWith('!');
    expect(failedLast(rows, failed, 0)).toEqual(['b', 'd', 'a!', 'c!']);
    expect(failedLast(rows, failed, 120_000)).toEqual(['b', 'd', 'c!', 'a!']);
    expect(failedLast([], failed, 0)).toEqual([]);
  });

  it("retryPending leaves another account's pending groups alone", async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    g.createdAt = new Date(Date.now() - 120_000);
    expect(
      await s.svc.retryPending({ accountId: 'acc-2', olderThanMs: 60_000 })
    ).toMatchObject({ attempted: 0 });
    expect(s.api.of('createGroup')).toHaveLength(1);
  });

  it('retryOne finishes a pending create; a complete or ENDED group is returned without a gateway call', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    const r = await s.svc.retryOne(g.id);
    expect(r.consentRequired).toBe(false);
    expect(s.store.groups.get(g.id)!.waGroupId).not.toBeNull();
    await s.svc.retryOne(g.id);
    expect(s.api.of('createGroup')).toHaveLength(2);
  });
});

describe('the pace of WhatsApp group creation (457)', () => {
  const NEXT = new Date('2026-12-18T10:00:00.000Z');
  const pending = (s: ReturnType<typeof setup>) => [...s.store.groups.values()];

  it('no slot: the group stays pending with the wait, and nothing is made', async () => {
    const s = setup();
    s.store.paceFull.set(CH, NEXT);
    const r = await s.open();
    expect(r).toMatchObject({
      consentRequired: false,
      group: { waGroupId: null, waCreateError: waitingForPaceText(NEXT) },
    });
    expect(s.api.of('createGroup')).toEqual([]);
    expect(s.store.claims.size).toBe(0);
    const [g] = pending(s);
    expect(g.waCreateError).toBe(
      'Waiting for this number: it can make its next group at 2026-12-18T10:00:00.000Z'
    );
    expect(unconfirmedCreate(g.waCreateError)).toBeNull();
    expect(s.store.slotAsks).toEqual([{ accountId: ACC, channelId: CH }]);
    // A person's retry waits too.
    await s.svc.retryOne(g.id);
    expect(s.api.of('createGroup')).toEqual([]);
    s.store.paceFull.clear();
    expect(await s.svc.retryOne(g.id)).toMatchObject({
      group: { waGroupId: expect.any(String) },
    });
    expect(s.api.of('createGroup')).toHaveLength(1);
  });

  it('a number just linked rests for a day, goes slowly for a week, then as before', async () => {
    const since = new Date('2026-12-22T12:18:00.000Z');
    const t = { ms: since.getTime() + 60_000 };
    const s = setup({ now: () => new Date(t.ms) });
    s.store.links.set(CH, { down: false, since });
    await s.open();
    const [g] = pending(s);
    expect(g.waCreateError).toBe(
      waitingForPaceText(new Date('2026-12-23T12:18:00.000Z'))
    );
    // Not for a person either.
    await s.svc.retryOne(g.id);
    expect(s.store.paces).toEqual([]);
    expect(s.api.of('createGroup')).toEqual([]);

    t.ms = since.getTime() + DAY;
    expect(await s.svc.retryOne(g.id)).toMatchObject({
      group: { waGroupId: expect.any(String) },
    });
    t.ms = since.getTime() + 8 * DAY;
    await s.open('R2');
    expect(s.store.paces).toEqual([SLOW_GROUP_PACE, GROUP_PACE]);
    expect(s.api.of('createGroup')).toHaveLength(2);
  });

  it('makes nothing on a number that is disconnected, and leaves it alone for the rest of the run', async () => {
    const s = setup();
    s.store.links.set(CH, { down: true, since: null });
    for (const ref of ['R1', 'R2']) await s.open(ref);
    const rows = pending(s);
    expect(rows.map((g) => g.waCreateError)).toEqual([
      NUMBER_DOWN_TEXT,
      NUMBER_DOWN_TEXT,
    ]);
    for (const g of rows) g.createdAt = new Date(Date.now() - 120_000);
    const claimed: string[] = [];
    const claim = s.store.claimCreate.bind(s.store);
    s.store.claimCreate = (id, ...rest) => {
      claimed.push(id);
      return claim(id, ...rest);
    };
    const failedChannels = new Set<string>();
    const r = await s.svc.retryPending({
      accountId: ACC,
      olderThanMs: 60_000,
      failedChannels,
    });
    expect(claimed).toEqual([rows[0].id]);
    expect(r).toMatchObject({ attempted: 1, created: [], failed: [] });
    expect([...failedChannels]).toEqual([CH]);
    expect(s.store.slotAsks).toEqual([]);
    expect(s.api.calls).toEqual([]);

    // Linked again, and long enough ago: the oldest is made first.
    s.store.links.clear();
    const after = await s.svc.retryPending({
      accountId: ACC,
      olderThanMs: 60_000,
    });
    expect(after.created).toEqual([rows[0].id, rows[1].id]);
  });

  /** Groups waiting two minutes already, all on `CH`, each with this reason. */
  const waitingWith = async (
    s: ReturnType<typeof setup>,
    reasons: (string | null)[],
    nowMs = Date.now()
  ) => {
    s.store.paceFull.set(CH, NEXT);
    for (const [i] of reasons.entries()) await s.open(`R${i}`);
    const rows = pending(s);
    for (const [i, g] of rows.entries())
      Object.assign(g, {
        createdAt: new Date(nowMs - 600_000),
        waCreateError: reasons[i],
      });
    return rows;
  };
  const run = (s: ReturnType<typeof setup>) =>
    s.svc.retryPending({ accountId: ACC, olderThanMs: 60_000 });
  const tried = { attempts: 2, at: new Date('2026-12-18T08:00:00.000Z') };

  it('linked again, the groups left out say until when the number waits; any other reason stays', async () => {
    // A run in which no earlier attempt has its turn to be looked for.
    const nowMs = Date.parse('2026-12-22T12:28:00.000Z');
    const s = setup({ now: () => new Date(nowMs) });
    const next = new Date(nowMs + 3_600_000);
    const reasons = [
      null,
      NUMBER_DOWN_TEXT,
      'need channel authorization for create group',
      unconfirmedError(tried, NUMBER_DOWN_TEXT),
      waitingForPaceText(new Date(nowMs - 1_000)),
      // Told by a number whose turn comes later than the one now.
      waitingForPaceText(new Date(next.getTime() + 1_000)),
      waitingForPaceText(new Date(nowMs + 1_000)),
      createRefusedText('opted_out'),
      'a member could not be added',
      NUMBER_DOWN_TEXT,
    ];
    const rows = await waitingWith(s, reasons, nowMs);
    s.store.paceFull.set(CH, next);
    // The last one's holder died while creating: that is not written over.
    s.store.claims.set(rows[9].id, { token: 'dead', until: nowMs - 1_000 });
    s.api.found = [];
    await run(s);
    const pace = waitingForPaceText(next);
    expect(rows.map((g) => g.waCreateError)).toEqual([
      pace,
      pace,
      pace,
      unconfirmedError(tried, pace),
      pace,
      pace,
      ...reasons.slice(6),
    ]);
    expect([...s.store.claims.keys()]).toEqual([rows[9].id]);
    expect(s.api.of('createGroup')).toEqual([]);
  });

  it('a count written after the list was read is kept', async () => {
    const s = setup();
    const rows = await waitingWith(s, [null, NUMBER_DOWN_TEXT]);
    const list = s.store.listPendingCreates.bind(s.store);
    const timedOut = unconfirmedError(tried, 'timed out');
    s.store.listPendingCreates = async (...args) => {
      const listed = (await list(...args)).map((g) => ({ ...g }));
      // A person's retry ends without an answer.
      rows[1].waCreateError = timedOut;
      return listed;
    };
    await run(s);
    expect(rows[1].waCreateError).toBe(timedOut);
    expect(s.store.claims.size).toBe(0);
  });

  describe('an attempt that may have made its group, while the number has no slot', () => {
    // On the hour the first of them has its turn; the number's next slot opens in a day.
    const NOW = Date.parse('2026-12-22T12:00:00.000Z');
    const pace = waitingForPaceText(new Date(NOW + DAY));
    const waitsADay = async (reasons: (string | null)[]) => {
      const t = { ms: NOW };
      const s = setup({ now: () => new Date(t.ms) });
      const rows = await waitingWith(s, reasons, NOW);
      s.store.paceFull.set(CH, new Date(NOW + DAY));
      const lookedFor = () =>
        s.api.of('findCreatedGroups').map((c) => c.args[1]);
      return { s, t, rows, lookedFor };
    };
    const lost = (g: SubmissionGroup, waGroupId = 'wag-lost@g.us') => ({
      waGroupId,
      createdAt: new Date(g.createdAt.getTime() + 60_000),
      owned: true,
      others: [],
    });

    it('is looked for all the same, and its group taken over', async () => {
      const { s, rows } = await waitsADay([
        pace,
        unconfirmedError(tried, pace),
      ]);
      s.api.found = [lost(rows[1])];
      expect((await run(s)).created).toEqual([rows[1].id]);
      expect(rows[1].waGroupId).toBe('wag-lost@g.us');
      expect(s.api.of('createGroup')).toEqual([]);
    });

    it('one a run and each every half hour, also one whose maker died', async () => {
      const { s, t, rows, lookedFor } = await waitsADay([
        unconfirmedError(tried, pace),
        pace,
        null,
        unconfirmedError(tried, pace),
      ]);
      s.store.claims.set(rows[2].id, { token: 'dead', until: NOW - 1_000 });
      s.api.found = [];
      const [first, , died, last] = rows.map((g) => g.subject);
      for (const looked of [[first], [first, died], [first, died, last]]) {
        await run(s);
        expect(lookedFor()).toEqual(looked);
        t.ms += 120_000;
      }
      for (; t.ms < NOW + 1_800_000; t.ms += 120_000) await run(s);
      expect(lookedFor()).toHaveLength(3);
      await run(s);
      expect(lookedFor()).toEqual([first, died, last, first]);
      expect(unconfirmedCreate(rows[2].waCreateError)?.attempts).toBe(1);
      expect(s.api.of('createGroup')).toEqual([]);
    });

    it('a look that settles nothing changes nothing until the slot opens', async () => {
      const text = unconfirmedError(tried, pace);
      const { s, t, rows } = await waitsADay([text]);
      for (const found of [
        [lost(rows[0]), lost(rows[0], 'b@g.us')],
        new Error('list failed'),
      ]) {
        s.api.found = found;
        expect((await run(s)).failed).toEqual([]);
        expect(rows[0].waCreateError).toBe(text);
        expect(s.store.claims.size).toBe(0);
      }
      expect(s.api.of('findCreatedGroups')).toHaveLength(2);
      s.api.found = [lost(rows[0]), lost(rows[0], 'b@g.us')];
      t.ms += DAY;
      await run(s);
      expect(unconfirmedCreate(rows[0].waCreateError)?.attempts).toBe(3);
    });
  });

  it('a phone that is not linked is asked once in a run', async () => {
    const s = setup();
    await waitingWith(s, [null, null, null]);
    s.store.paceFull.clear();
    s.api.createError = Object.assign(
      new Error('need channel authorization for create group'),
      { status: 409 }
    );
    expect((await run(s)).failed).toHaveLength(1);
    expect(s.api.of('createGroup')).toHaveLength(1);
    expect(s.store.slotsVoided).toHaveLength(1);
  });

  it('nothing is made while the number cannot be read, and the group is tried again', async () => {
    const s = setup();
    const read = s.store.numberLink.bind(s.store);
    s.store.numberLink = async () => {
      throw new Error('whatsapp_config: db down');
    };
    await s.open();
    const [g] = pending(s);
    expect(g.waCreateError).toBe("this number's pace could not be read");
    expect(s.store.claims.size).toBe(0);
    expect(s.api.calls).toEqual([]);
    s.store.numberLink = read;
    g.createdAt = new Date(Date.now() - 120_000);
    expect((await run(s)).created).toEqual([g.id]);
  });

  it('many groups waiting for one number do not hide those of another', async () => {
    const s = setup();
    const rows = await waitingWith(s, [
      ...Array.from({ length: 60 }, () => waitingForPaceText(NEXT)),
      null,
    ]);
    rows[60].channelId = 'ch-2';
    expect((await run(s)).created).toEqual([rows[60].id]);
  });

  it('a disconnected number is not asked for a lost group either', async () => {
    const s = setup();
    await s.open();
    const [g] = pending(s);
    Object.assign(g, {
      waGroupId: null,
      waCreateError: unconfirmedError(
        { attempts: MAX_CREATE_ATTEMPTS, at: new Date(0) },
        'timed out'
      ),
    });
    s.api.calls = [];
    s.store.links.set(CH, { down: true, since: null });
    await s.svc.retryOne(g.id);
    expect(s.api.calls).toEqual([]);
    // A person asked: one more attempt, for the cron to make.
    expect(g.waCreateError).toBe(
      unconfirmedError(
        { attempts: MAX_CREATE_ATTEMPTS - 1, at: new Date(0) },
        NUMBER_DOWN_TEXT
      )
    );
  });

  it('an unconfirmed count stays in front of the wait', async () => {
    const t = { ms: Date.now() };
    const s = setup({ now: () => new Date(t.ms) });
    s.api.createError = Object.assign(new Error('timed out'), { status: 503 });
    await expect(s.open()).rejects.toThrow('timed out');
    const [g] = pending(s);
    const first = unconfirmedCreate(g.waCreateError)!;
    expect(first.attempts).toBe(1);
    t.ms += 180_000;
    s.api.found = [];
    s.store.paceFull.set(CH, NEXT);
    await s.open();
    expect(s.api.of('createGroup')).toHaveLength(1);
    expect(g.waCreateError).toBe(
      unconfirmedError(first, waitingForPaceText(NEXT))
    );
    expect(unconfirmedCreate(g.waCreateError)).toEqual(first);
  });

  it('gives the slot back only after a definite refusal', async () => {
    const refused = setup();
    refused.api.fail.add('createGroup');
    await expect(refused.open()).rejects.toThrow(/createGroup failed/);
    expect(refused.store.slotsTaken).toHaveLength(1);
    expect(refused.store.slotsVoided).toEqual(refused.store.slotsTaken);

    const made = setup();
    await made.open();
    expect(made.store.slotsTaken).toHaveLength(1);
    expect(made.store.slotsVoided).toEqual([]);

    const unconfirmed = setup();
    unconfirmed.api.createError = Object.assign(new Error('timed out'), {
      status: 503,
    });
    await expect(unconfirmed.open()).rejects.toThrow('timed out');
    expect(unconfirmed.store.slotsTaken).toHaveLength(1);
    expect(unconfirmed.store.slotsVoided).toEqual([]);
  });

  it('a slot that could not be given back is logged, never thrown', async () => {
    const warn = vi.fn();
    const s = setup({ logger: { warn } });
    s.store.voidCreateSlot = async () => {
      throw new Error('db down');
    };
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow(/createGroup failed/);
    expect(warn).toHaveBeenCalledWith(
      'group creation slot could not be given back',
      expect.anything()
    );
  });

  it('the cron claims nothing more on a paced number in the same run, and moves nothing off it', async () => {
    // A stand-in only for a number that failed, as stand-in.ts answers for a down one.
    const s = setup({
      standInNumber: async (g, failed) =>
        failed.has(g.channelId!) ? 'other-number' : null,
    });
    s.api.createError = Object.assign(new Error('bad'), { status: 400 });
    for (const ref of ['R1', 'R2', 'R3'])
      await expect(s.open(ref)).rejects.toThrow();
    s.api.createError = null;
    const rows = pending(s);
    for (const g of rows) {
      g.createdAt = new Date(Date.now() - 120_000);
      g.waCreateError = null;
    }
    rows[2].channelId = 'other-number';
    s.api.calls = [];
    s.store.paceFull.set(CH, NEXT);
    const claimed: string[] = [];
    const claim = s.store.claimCreate.bind(s.store);
    s.store.claimCreate = (id, ...rest) => {
      claimed.push(id);
      return claim(id, ...rest);
    };
    const failedChannels = new Set<string>();
    const r = await s.svc.retryPending({
      accountId: ACC,
      olderThanMs: 60_000,
      failedChannels,
    });
    expect(claimed).toEqual([rows[0].id, rows[2].id]);
    expect(r).toMatchObject({ attempted: 2, created: [rows[2].id] });
    expect(failedChannels.size).toBe(0);
    expect(s.store.moves).toEqual([]);
    expect(rows[1].channelId).toBe(CH);
    expect(rows[0].waCreateError).toBe(waitingForPaceText(NEXT));
  });

  it("a person's retry of a stopped group that finds no slot leaves one attempt to the cron", async () => {
    const s = setup();
    s.store.paceFull.set(CH, NEXT);
    await s.open();
    const [g] = pending(s);
    const last = {
      attempts: MAX_CREATE_ATTEMPTS,
      at: new Date(Date.now() - 3_600_000),
    };
    g.waCreateError = unconfirmedError(last, 'need channel authorization');
    g.createdAt = new Date(Date.now() - 3_600_000);
    // The cron leaves a stopped group alone.
    await s.svc.retryPending({ accountId: ACC, olderThanMs: 60_000 });
    expect(g.waCreateError).toBe(
      unconfirmedError(last, 'need channel authorization')
    );
    // A person's press with no slot free: one attempt short of the limit, waiting.
    await s.svc.retryOne(g.id);
    expect(s.api.of('createGroup')).toEqual([]);
    expect(g.waCreateError).toBe(
      unconfirmedError(
        { ...last, attempts: MAX_CREATE_ATTEMPTS - 1 },
        waitingForPaceText(NEXT)
      )
    );
    // Once the number has a slot, the cron makes it (attempt 5).
    s.store.paceFull.clear();
    const r = await s.svc.retryPending({ accountId: ACC, olderThanMs: 60_000 });
    expect(r).toMatchObject({ created: [g.id] });
    expect(s.api.of('createGroup')).toHaveLength(1);
  });

  it('a group waiting for its number keeps its place in the queue', async () => {
    const s = setup();
    s.store.paceFull.set(CH, NEXT);
    for (const ref of ['R1', 'R2']) await s.open(ref);
    const [older, newer] = pending(s);
    older.createdAt = new Date(Date.now() - 600_000);
    newer.createdAt = new Date(Date.now() - 300_000);
    newer.waCreateError = null;
    expect(older.waCreateError).toBe(waitingForPaceText(NEXT));
    s.store.paceFull.clear();
    const claimed: string[] = [];
    const claim = s.store.claimCreate.bind(s.store);
    s.store.claimCreate = (id, ...rest) => {
      claimed.push(id);
      return claim(id, ...rest);
    };
    await s.svc.retryPending({ accountId: ACC, olderThanMs: 60_000 });
    expect(claimed[0]).toBe(older.id);
  });

  it('a pace that cannot be read makes nothing', async () => {
    const warn = vi.fn();
    const s = setup({ logger: { warn } });
    s.store.paceError = new Error('db down');
    const r = await s.open();
    expect(r).toMatchObject({ group: { waGroupId: null } });
    expect(s.api.of('createGroup')).toEqual([]);
    expect(s.store.claims.size).toBe(0);
    expect(pending(s)[0].waCreateError).toBe(
      "this number's pace could not be read"
    );
    expect(warn).toHaveBeenCalledWith(
      'group creation pace could not be read',
      expect.anything()
    );
  });
});

describe('the company phones make the groups one after another (476)', () => {
  const [A, B, C] = ['ch-a', 'ch-b', 'ch-c'];
  const HOUR = 3_600_000;
  const NOW = Date.parse('2026-12-23T10:00:00.000Z');
  /** Two groups are this far apart, whichever numbers make them (477). */
  const APART = GROUP_PACE.apartMs;
  const status = (n: number) =>
    Object.assign(new Error(`http ${n}`), { status: n });

  /** A, B and C take turns, the one whose last slot is longest ago first; every group is given CH. */
  function world(o: { restsUntil?: Date; pace?: GroupPace } = {}) {
    const t = { ms: NOW };
    const w = { numbers: [A, B, C], restsUntil: o.restsUntil ?? null };
    const taken: { slot: string; id: string; at: number }[] = [];
    const last = (id: string) => taken.findLastIndex((x) => x.id === id);
    const warn = vi.fn();
    const s = setup({
      now: () => new Date(t.ms),
      logger: { warn },
      createTurn: async (_account, failed) => ({
        numbers: w.numbers
          .filter((id) => !failed.has(id))
          .sort((a, b) => last(a) - last(b)),
        pace: o.pace ?? GROUP_PACE,
        restsUntil: w.restsUntil,
      }),
    });
    const take = s.store.takeCreateSlot.bind(s.store);
    s.store.takeCreateSlot = async (account, id, pace) => {
      const got = await take(account, id, pace);
      if (!got.ok) return got;
      const before = taken.at(-1);
      if (before && before.at + pace.apartMs > t.ms) {
        s.store.slotsTaken.pop();
        return { ok: false, nextAt: new Date(before.at + pace.apartMs) };
      }
      taken.push({ slot: got.slot, id, at: t.ms });
      return got;
    };
    const giveBack = s.store.voidCreateSlot.bind(s.store);
    s.store.voidCreateSlot = async (slot) => {
      taken.splice(
        taken.findIndex((x) => x.slot === slot),
        1
      );
      await giveBack(slot);
    };
    /** What a create on a number fails with. */
    const failing = new Map<string, Error>();
    const create = s.api.createGroup.bind(s.api);
    s.api.createGroup = async (id, ...rest) => {
      const err = failing.get(id);
      if (err) s.api.calls.push({ method: 'createGroup', args: [id, ...rest] });
      if (err) throw err;
      return create(id, ...rest);
    };
    const rows = () => [...s.store.groups.values()];
    /** Rows the cron finds waiting, with these errors. */
    const waiting = async (...errors: (string | null)[]) => {
      for (const [i, waCreateError] of errors.entries()) {
        const { groupId } = await s.store.open({
          accountId: ACC,
          submissionRef: `R${i}`,
          contactId: 'c-1',
          channelId: CH,
          subject: `Case R${i}`,
          coordinatorPhone: null,
          access: ACCESS,
          keyId: null,
          customerName: null,
        });
        Object.assign(s.store.groups.get(groupId)!, {
          createdAt: new Date(NOW - 600_000 + i),
          waCreateError,
        });
      }
      return rows();
    };
    const run = (failedChannels = new Set<string>()) =>
      s.svc.retryPending({
        accountId: ACC,
        olderThanMs: 60_000,
        failedChannels,
      });
    const madeOn = () => s.api.of('createGroup').map((c) => c.args[0]);
    return { ...s, w, t, warn, failing, rows, waiting, run, madeOn };
  }

  it('each group by the next one, whatever number it was given', async () => {
    const s = world({ pace: SLOW_GROUP_PACE });
    for (const ref of ['R1', 'R2', 'R3', 'R4', 'R5']) {
      await s.open(ref);
      s.t.ms += SLOW_GROUP_PACE.apartMs;
    }
    expect(s.madeOn()).toEqual([A, B, C, A, B]);
    expect(s.rows().map((g) => g.channelId)).toEqual([A, B, C, A, B]);
    // All keep the pace they were given together.
    expect(new Set(s.store.paces)).toEqual(new Set([SLOW_GROUP_PACE]));
    expect(s.store.slotsVoided).toEqual([]);
  });

  it('the row names the number before it is asked, and the invite goes out from it', async () => {
    const s = world();
    s.api.refused = ['971500000001'];
    s.api.link = 'https://chat.whatsapp.com/AbCdEf1234567890';
    let named: string | null = null;
    s.api.hook = async () => {
      named = s.rows()[0].channelId;
    };
    expect(await s.open()).toMatchObject({
      inviteSent: true,
      group: { channelId: A, waGroupId: expect.any(String) },
    });
    expect(named).toBe(A);
    expect(s.api.of('sendInvite')[0].args[0]).toBe(A);
  });

  it('one without a slot is passed over; with none, the group waits for the first that opens', async () => {
    const s = world();
    s.store.paceFull.set(A, new Date(NOW + 3 * HOUR));
    await s.open('R1');
    expect(s.madeOn()).toEqual([B]);
    s.store.paceFull.set(B, new Date(NOW + HOUR));
    s.store.paceFull.set(C, new Date(NOW + 2 * HOUR));
    await s.open('R2');
    expect(s.madeOn()).toEqual([B]);
    expect(s.rows()[1]).toMatchObject({
      channelId: CH,
      waCreateError: waitingForPaceText(new Date(NOW + HOUR)),
    });
    expect(s.store.claims.size).toBe(0);
    // One that is done resting before that is the first.
    s.w.restsUntil = new Date(NOW + HOUR / 2);
    await s.open('R3');
    expect(s.rows()[2].waCreateError).toBe(
      waitingForPaceText(new Date(NOW + HOUR / 2))
    );
  });

  it('with none connected it waits for one, or for one that rests', async () => {
    const s = world();
    s.w.numbers = [];
    await s.open('R1');
    expect(s.rows()[0].waCreateError).toBe(NUMBER_DOWN_TEXT);
    s.w.restsUntil = new Date(NOW + HOUR);
    await s.open('R2');
    expect(s.rows()[1].waCreateError).toBe(
      waitingForPaceText(new Date(NOW + HOUR))
    );
    expect(s.api.calls).toEqual([]);
  });

  describe('a number that cannot make a group', () => {
    const unable = (asked: boolean) =>
      new SubmissionGroupNumberUnableError(status(409), asked);

    it('and never asked WhatsApp gives its slot back: the next makes the group at once', async () => {
      const s = world();
      s.failing.set(A, unable(false));
      expect(await s.open()).toMatchObject({ group: { channelId: B } });
      expect(s.madeOn()).toEqual([A, B]);
      expect(s.store.slotsVoided).toEqual([s.store.slotsTaken[0]]);
      expect(s.warn).toHaveBeenCalledWith(
        'a number could not make a group',
        expect.objectContaining({ channelId: A })
      );
      // Linked again, it is the first.
      s.failing.clear();
      s.t.ms += APART;
      await s.open('S-2');
      expect(s.madeOn()).toEqual([A, B, A]);
    });

    it('but asked WhatsApp keeps its slot: no other is asked before the interval is over', async () => {
      const s = world();
      s.failing.set(A, unable(true));
      await expect(s.open()).rejects.toThrow('http 409');
      const [g] = s.rows();
      expect(s.madeOn()).toEqual([A]);
      expect(g.waCreateError).toBe('http 409');
      expect(s.store.slotsVoided).toEqual([]);
      expect(s.store.claims.size).toBe(0);
      s.failing.clear();
      s.t.ms += APART;
      await s.open();
      expect(s.madeOn()).toEqual([A, B]);
      expect(g).toMatchObject({
        channelId: B,
        waGroupId: expect.any(String),
        waCreateError: null,
      });
    });

    it('a group that WhatsApp refuses on every number does not hold up those behind it', async () => {
      const s = world();
      const rows = await s.waiting(null, null, null);
      const create = s.api.createGroup.bind(s.api);
      const tried: string[] = [];
      s.api.createGroup = async (id, who, subject, ...rest) => {
        tried.push(`${subject} ${id}`);
        if (subject === 'Case R0') throw unable(true);
        return create(id, who, subject, ...rest);
      };
      await s.run();
      s.t.ms += 120_000;
      await s.run();
      const next = waitingForPaceText(new Date(NOW + APART));
      expect(rows.map((g) => g.waCreateError)).toEqual([
        'http 409',
        next,
        null,
      ]);
      s.t.ms = NOW;
      for (let i = 0; i < 3; i++) {
        s.t.ms += APART;
        await s.run();
      }
      expect(tried).toEqual([
        `Case R0 ${A}`,
        `Case R1 ${B}`,
        `Case R2 ${C}`,
        `Case R0 ${A}`,
      ]);
      expect(s.store.slotsVoided).toEqual([]);
    });

    it('with no other: the reason is kept, and no attempt counted', async () => {
      const s = world();
      for (const id of [A, B, C]) s.failing.set(id, unable(false));
      await expect(s.open()).rejects.toThrow('http 409');
      expect(s.madeOn()).toEqual([A, B, C]);
      expect(s.rows()[0].waCreateError).toBe('http 409');
      expect(s.store.slotsVoided).toEqual(s.store.slotsTaken);
      expect(s.store.claims.size).toBe(0);
    });

    it('with another that has no slot: the group waits for that one', async () => {
      const s = world();
      s.w.numbers = [A, B];
      s.failing.set(A, unable(false));
      s.store.paceFull.set(B, new Date(NOW + HOUR));
      await s.open();
      expect(s.rows()[0].waCreateError).toBe(
        waitingForPaceText(new Date(NOW + HOUR))
      );
    });

    it('that took long to say so: the next is asked in a later run, not under the same claim', async () => {
      const s = world();
      await s.waiting(null);
      for (const id of [A, B]) s.failing.set(id, unable(false));
      const create = s.api.createGroup.bind(s.api);
      s.api.createGroup = async (...args) => {
        s.t.ms += 40_000;
        return create(...args);
      };
      await s.run();
      expect(s.madeOn()).toEqual([A]);
      expect(s.rows()[0].waCreateError).toBe('http 409');
      expect(s.store.claims.size).toBe(0);
      s.failing.delete(B);
      await s.run(new Set([A]));
      expect(s.madeOn()).toEqual([A, B]);
      expect(s.rows()[0].waGroupId).not.toBeNull();
    });

    it('the cron asks it no more in this run', async () => {
      const s = world();
      await s.waiting(null, null);
      s.failing.set(A, unable(false));
      const failed = new Set<string>();
      expect((await s.run(failed)).created).toHaveLength(1);
      expect([...failed]).toEqual([A]);
      s.t.ms += APART;
      await s.run(failed);
      expect(s.madeOn()).toEqual([A, B, C]);
    });
  });

  it('any other failure is the group’s own: no other number is asked for it', async () => {
    const s = world();
    s.failing.set(A, status(400));
    await expect(s.open()).rejects.toThrow('http 400');
    expect(s.madeOn()).toEqual([A]);
    expect(s.store.slotsVoided).toHaveLength(1);
  });

  it('a row that could not be moved is not made there, and the next is asked', async () => {
    const s = world();
    s.store.moveHook = (id, to) => {
      if (to === A) return false;
      s.store.groups.get(id)!.channelId = to;
      return true;
    };
    await s.open();
    expect(s.madeOn()).toEqual([B]);
    expect(s.store.slotsVoided).toEqual([s.store.slotsTaken[0]]);
  });

  it('a move whose answer was lost is followed', async () => {
    const s = world();
    s.store.moveHook = (id, to) => {
      s.store.groups.get(id)!.channelId = to;
      throw new Error('timed out');
    };
    expect(await s.open()).toMatchObject({ group: { channelId: A } });
    expect(s.madeOn()).toEqual([A]);
  });

  it('whose turn it is cannot be read: the group is made on its own number', async () => {
    const warn = vi.fn();
    const s = setup({
      logger: { warn },
      createTurn: async () => {
        throw new Error('db down');
      },
    });
    await s.open();
    expect(s.api.of('createGroup')[0].args[0]).toBe(CH);
    expect(warn).toHaveBeenCalledWith(
      'whose turn it is to make a group could not be read',
      expect.anything()
    );
  });

  describe('after an attempt without an answer', () => {
    const lostOn = async () => {
      const s = world();
      s.failing.set(A, status(503));
      await expect(s.open()).rejects.toThrow('http 503');
      s.failing.clear();
      s.t.ms += APART;
      const [g] = s.rows();
      expect(g.channelId).toBe(A);
      expect(unconfirmedCreate(g.waCreateError)?.attempts).toBe(1);
      return { s, g };
    };

    it('its number’s groups are looked through, then the next one makes it', async () => {
      const { s, g } = await lostOn();
      s.api.found = [];
      await s.open();
      expect(s.api.of('findCreatedGroups').map((c) => c.args[0])).toEqual([A]);
      expect(s.madeOn()).toEqual([A, B]);
      expect(g).toMatchObject({ channelId: B, waCreateError: null });
      // The lost one may have been made: it counts.
      expect(s.store.slotsVoided).toEqual([]);
    });

    it('one found there is taken over on that number', async () => {
      const { s, g } = await lostOn();
      s.api.found = [
        {
          waGroupId: 'lost@g.us',
          createdAt: new Date(g.createdAt.getTime() + 60_000),
          owned: true,
          others: [],
        },
      ];
      await s.open();
      expect(s.madeOn()).toEqual([A]);
      expect(g).toMatchObject({ channelId: A, waGroupId: 'lost@g.us' });
    });

    it('while that number is down the group waits for it: no other one makes it', async () => {
      const { s, g } = await lostOn();
      s.store.links.set(A, { down: true, since: null });
      await s.open();
      expect(s.api.of('findCreatedGroups')).toEqual([]);
      expect(s.madeOn()).toEqual([A]);
      expect(g).toMatchObject({ channelId: A });
      expect(g.waCreateError).toContain(NUMBER_DOWN_TEXT);
      expect(unconfirmedCreate(g.waCreateError)?.attempts).toBe(1);
    });
  });

  describe('in the cron', () => {
    it('one group a run, by the next number each time', async () => {
      const s = world();
      await s.waiting(null, null, null, null);
      for (const made of [[A], [A, B], [A, B, C], [A, B, C, A]]) {
        expect((await s.run()).created).toHaveLength(1);
        expect(s.madeOn()).toEqual(made);
        s.t.ms += APART;
      }
    });

    it('nothing after one that failed either: it may have been made', async () => {
      const s = world();
      const rows = await s.waiting(null, null);
      s.failing.set(A, status(503));
      expect(await s.run()).toMatchObject({ created: [], attempted: 1 });
      expect(s.madeOn()).toEqual([A]);
      expect(rows[1].waCreateError).toBeNull();
      // The next one made begins with the other.
      s.t.ms += APART;
      await s.run();
      expect(s.madeOn()).toEqual([A, B]);
      expect(rows[1].channelId).toBe(B);
    });

    it('with no slot left every group says the same time, and one was claimed', async () => {
      const s = world();
      const rows = await s.waiting(null, NUMBER_DOWN_TEXT, null);
      rows[1].channelId = B;
      const next = new Date(NOW + HOUR);
      for (const id of [A, B, C]) s.store.paceFull.set(id, next);
      expect(await s.run()).toMatchObject({ attempted: 1, created: [] });
      expect(rows[0].waCreateError).toBe(waitingForPaceText(next));
      expect(rows[1].waCreateError).toBe(waitingForPaceText(next));
      expect(s.store.slotAsks).toHaveLength(3);
      expect(s.store.claims.size).toBe(0);
    });

    it('one that may have been made keeps saying that its own number is down', async () => {
      const s = world();
      const lost = { attempts: 1, at: new Date(NOW - 300_000) };
      const waits = unconfirmedError(lost, NUMBER_DOWN_TEXT);
      const rows = await s.waiting(
        null,
        waits,
        unconfirmedError(lost, waitingForPaceText(new Date(NOW - 1_000)))
      );
      const next = new Date(NOW + HOUR);
      for (const id of [A, B, C]) s.store.paceFull.set(id, next);
      s.store.links.set(CH, { down: true, since: null });
      // A run in which neither has its turn to be looked for.
      s.t.ms = NOW + 4 * 120_000;
      await s.run();
      expect(rows.map((g) => g.waCreateError)).toEqual([
        waitingForPaceText(next),
        waits,
        unconfirmedError(lost, waitingForPaceText(next)),
      ]);
    });

    it('a number that failed in this run is not asked, and its groups go on elsewhere', async () => {
      const s = world();
      const rows = await s.waiting(null);
      rows[0].channelId = A;
      expect((await s.run(new Set([A]))).created).toEqual([rows[0].id]);
      expect(s.madeOn()).toEqual([B]);
    });

    it('with all of them failed in this run the groups keep what they say', async () => {
      const s = world();
      const rows = await s.waiting('a member could not be added', null);
      expect((await s.run(new Set([A, B, C]))).attempted).toBe(1);
      expect(rows.map((g) => g.waCreateError)).toEqual([
        'a member could not be added',
        null,
      ]);
      expect(s.store.claims.size).toBe(0);
      expect(s.api.calls).toEqual([]);
    });

    it('after the one it made, an earlier attempt is looked for, never made', async () => {
      const s = world();
      const lost = unconfirmedError(
        { attempts: 1, at: new Date(NOW - 300_000) },
        'timed out'
      );
      const rows = await s.waiting(null, lost);
      rows[1].channelId = B;
      // The run in which it has its turn (every 15th for a single one).
      s.t.ms = Math.ceil(NOW / 1_800_000) * 1_800_000;
      s.api.found = [];
      expect((await s.run()).created).toEqual([rows[0].id]);
      expect(s.api.of('findCreatedGroups').map((c) => c.args[0])).toEqual([B]);
      expect(s.madeOn()).toEqual([A]);
      expect(rows[1]).toMatchObject({ waGroupId: null, waCreateError: lost });
      expect(s.store.claims.size).toBe(0);
      // The next one made is this.
      s.t.ms += APART;
      expect((await s.run()).created).toEqual([rows[1].id]);
      expect(s.madeOn()).toEqual([A, B]);
    });

    it('one found that way is taken over in the same run', async () => {
      const s = world();
      const rows = await s.waiting(
        null,
        unconfirmedError({ attempts: 1, at: new Date(NOW - 300_000) }, 'x')
      );
      rows[1].channelId = B;
      s.t.ms = Math.ceil(NOW / 1_800_000) * 1_800_000;
      s.api.found = [
        {
          waGroupId: 'lost@g.us',
          createdAt: new Date(NOW - 400_000),
          owned: true,
          others: [],
        },
      ];
      expect((await s.run()).created).toEqual(rows.map((g) => g.id));
      expect(rows[1]).toMatchObject({ channelId: B, waGroupId: 'lost@g.us' });
      expect(s.madeOn()).toEqual([A]);
    });
  });

  it("a person's retry is made in turn as well", async () => {
    const s = world();
    const [g] = await s.waiting('a member could not be added');
    await s.svc.retryOne(g.id);
    expect(s.madeOn()).toEqual([A]);
    expect(g.channelId).toBe(A);
  });
});

describe('SubmissionGroupService.sendMediaFromCrm', () => {
  const LINK =
    'https://db.example.org/storage/v1/object/public/chat-media/account-a/groups/1-scan.pdf';
  const PATH = 'account-a/groups/1-scan.pdf';
  const doc = (groupId: string, extra: Record<string, unknown> = {}) => ({
    groupId,
    userId: 'ali',
    kind: 'document' as const,
    link: LINK,
    path: PATH,
    caption: 'the form',
    filename: 'scan.pdf',
    mimeType: 'application/pdf',
    ...extra,
  });

  it('stores the media row and sends the prefixed caption from the hosting number', async () => {
    const s = setup();
    const g = await opened(s);
    const r = await s.svc.sendMediaFromCrm(doc(g.id));
    expect(r.prefixedBody).toBe('Ali (Agent): the form');
    expect(s.api.of('sendGroupMedia').map((c) => c.args)).toEqual([
      [
        CH,
        g.waGroupId,
        {
          kind: 'document',
          link: LINK,
          caption: 'Ali (Agent): the form',
          filename: 'scan.pdf',
          mimeType: 'application/pdf',
        },
      ],
    ]);
    expect(s.api.of('sendGroupText')).toEqual([]);
    const [m] = s.store.messages;
    expect(m).toMatchObject({
      type: 'document',
      body: 'the form',
      prefixedBody: 'Ali (Agent): the form',
      media: {
        link: LINK,
        mime_type: 'application/pdf',
        filename: 'scan.pdf',
        path: PATH,
      },
      sendStatus: 'sent',
      waMessageId: r.waMessageId,
    });
  });

  it("a voice note is stored as 'audio' and sent as 'voice'; no caption sends just the name", async () => {
    const s = setup();
    const g = await opened(s);
    await s.svc.sendMediaFromCrm(
      doc(g.id, {
        kind: 'voice',
        caption: undefined,
        filename: undefined,
        mimeType: 'audio/ogg',
      })
    );
    const [call] = s.api.of('sendGroupMedia');
    expect(call.args[2]).toMatchObject({
      kind: 'voice',
      caption: 'Ali (Agent)',
    });
    expect(s.store.messages[0]).toMatchObject({
      type: 'audio',
      body: '',
      prefixedBody: 'Ali (Agent)',
    });
  });

  it("keeps the prefixed caption within WhatsApp's 1024 characters", async () => {
    const s = setup();
    const g = await opened(s);
    await s.svc.sendMediaFromCrm(doc(g.id, { caption: 'x'.repeat(1024) }));
    const [call] = s.api.of('sendGroupMedia');
    const sent = (call.args[2] as { caption: string }).caption;
    expect(sent).toHaveLength(1024);
    expect(sent.startsWith('Ali (Agent): x')).toBe(true);
    expect(s.store.messages[0]).toMatchObject({ prefixedBody: sent });
  });

  it('consent refused: the row is settled blocked and nothing is sent', async () => {
    const s = setup();
    const g = await opened(s);
    s.consent.answer = { allowed: false, phone: '1', reason: 'opted_out' };
    await expect(s.svc.sendMediaFromCrm(doc(g.id))).rejects.toBeInstanceOf(
      SubmissionGroupSendBlockedError
    );
    expect(s.api.of('sendGroupMedia')).toEqual([]);
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['blocked']);
  });

  it('a lost gateway answer is unconfirmed, a refusal keeps its own error', async () => {
    const send = async (err: Error) => {
      const s = setup();
      const g = await opened(s);
      s.api.sendGroupMedia = async () => {
        throw err;
      };
      const thrown = await s.svc.sendMediaFromCrm(doc(g.id)).catch((e) => e);
      expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['failed']);
      return thrown;
    };
    const lost = new WhapiError('timed out', 503);
    expect(await send(lost)).toBeInstanceOf(
      SubmissionGroupSendUnconfirmedError
    );
    const refused = new WhapiError('not allowed', 403);
    expect(await send(refused)).toBe(refused);
    const gone = new SubmissionGroupChannelError('ch-1');
    expect(await send(gone)).toBe(gone);
  });

  it('gateway error: the row is settled failed and the error reaches the caller', async () => {
    const s = setup();
    const g = await opened(s);
    s.api.fail.add('sendGroupMedia');
    await expect(s.svc.sendMediaFromCrm(doc(g.id))).rejects.toThrow(
      /sendGroupMedia failed/
    );
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['failed']);
  });

  it('refused by the begin RPC: SEND_NOT_ALLOWED, nothing stored or sent', async () => {
    const s = setup();
    const g = await opened(s);
    await expect(
      s.svc.sendMediaFromCrm(doc(g.id, { userId: 'eve' }))
    ).rejects.toMatchObject({ reason: 'SEND_NOT_ALLOWED' });
    s.store.beginMediaSend = async () => null;
    await expect(s.svc.sendMediaFromCrm(doc(g.id))).rejects.toMatchObject({
      reason: 'SEND_NOT_ALLOWED',
    });
    expect(s.api.of('sendGroupMedia')).toEqual([]);
    expect(s.store.messages).toEqual([]);
  });
});

describe("a message from the sender's own number", () => {
  const LINK = 'https://db.example.org/a/1-scan.pdf';
  const doc = (groupId: string, caption?: string) => ({
    groupId,
    userId: 'ali',
    kind: 'document' as const,
    link: LINK,
    path: 'account-a/groups/1-scan.pdf',
    caption,
  });

  it('goes out from it as written, and is stored so', async () => {
    const ownNumber = vi.fn(async (_g: SubmissionGroup, u: string) =>
      u === 'ali' ? 'ali-phone' : null
    );
    const s = setup({ ownNumber });
    const g = await opened(s);
    const r = await s.svc.sendFromCrm({
      groupId: g.id,
      userId: 'ali',
      text: 'hi',
    });
    expect(r.prefixedBody).toBe('hi');
    expect(ownNumber.mock.calls[0][0].waGroupId).toBe(g.waGroupId);
    // Somebody without one still writes from the hosting number.
    await s.svc.sendFromCrm({ groupId: g.id, userId: 'noor', text: 'hi' });
    expect(s.api.of('sendGroupText').map((c) => c.args)).toEqual([
      ['ali-phone', g.waGroupId, 'hi'],
      [CH, g.waGroupId, 'Noor (Coordinator): hi'],
    ]);
    expect(s.store.messages.map((m) => [m.body, m.prefixedBody])).toEqual([
      ['hi', 'hi'],
      ['hi', 'Noor (Coordinator): hi'],
    ]);
  });

  it('not what the CRM writes in their name: that goes out from the hosting number', async () => {
    const s = setup({ ownNumber: async () => 'ali-phone' });
    const g = await opened(s);
    await s.svc.sendFromCrm({
      groupId: g.id,
      userId: 'ali',
      text: 'hi',
      automatic: true,
    });
    expect(s.api.of('sendGroupText').map((c) => c.args)).toEqual([
      [CH, g.waGroupId, 'Ali (Agent): hi'],
    ]);
  });

  it('an attachment carries its own caption, or none', async () => {
    const s = setup({ ownNumber: async () => 'ali-phone' });
    const g = await opened(s);
    await s.svc.sendMediaFromCrm(doc(g.id, 'the form'));
    await s.svc.sendMediaFromCrm(doc(g.id));
    expect(
      s.api
        .of('sendGroupMedia')
        .map(({ args }) => [args[0], (args[2] as GroupMediaSend).caption])
    ).toEqual([
      ['ali-phone', 'the form'],
      ['ali-phone', undefined],
    ]);
    expect(s.store.messages.map((m) => m.prefixedBody)).toEqual([
      'the form',
      '',
    ]);
  });

  it('a lookup that fails sends from the hosting number', async () => {
    const warn = vi.fn();
    const s = setup({
      logger: { warn },
      ownNumber: async () => {
        throw new Error('db down');
      },
    });
    const g = await opened(s);
    await s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'hi' });
    expect(s.api.of('sendGroupText').map((c) => c.args)).toEqual([
      [CH, g.waGroupId, 'Ali (Agent): hi'],
    ]);
    expect(warn).toHaveBeenCalledWith(
      "the sender's own number could not be looked up",
      { groupId: g.id, err: 'db down' }
    );
  });

  it('says when that number refused, and never tries the hosting one', async () => {
    let own: string | null = 'ali-phone';
    const s = setup({ ownNumber: async () => own });
    const g = await opened(s);
    const refusal = new WhapiError('not a member', 403);
    const send = vi.spyOn(s.api, 'sendGroupText').mockRejectedValue(refusal);
    const hi = { groupId: g.id, userId: 'ali', text: 'hi' };
    const mine = await s.svc.sendFromCrm(hi).catch((e: unknown) => e);
    expect(mine).toBeInstanceOf(SubmissionGroupOwnNumberError);
    expect((mine as Error).cause).toBe(refusal);
    expect(send).toHaveBeenCalledTimes(1);
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['failed']);
    own = null;
    await expect(s.svc.sendFromCrm(hi)).rejects.toBe(refusal);
  });

  describe('that gave no answer', () => {
    const hi = { userId: 'ali', text: 'hi' };
    const lost = new WhapiError('timeout', 504);
    /** The gateway call ends in `err`; `before` happens while it runs. */
    const sending = async (
      err: Error,
      own: string | null = 'ali-phone',
      before?: (store: FakeStore, messageId: string) => unknown
    ) => {
      const s = setup({ ownNumber: async () => own });
      const g = await opened(s);
      vi.spyOn(s.api, 'sendGroupText').mockImplementation(async () => {
        await before?.(s.store, s.store.messages[0].id);
        throw err;
      });
      const thrown = await s.svc
        .sendFromCrm({ ...hi, groupId: g.id })
        .catch((e: unknown) => e);
      return { thrown, status: s.store.messages[0].sendStatus };
    };

    it('stays pending, for its own echo to settle', async () => {
      const mine = await sending(lost);
      expect(mine.thrown).toBeInstanceOf(SubmissionGroupSendUnconfirmedError);
      expect(mine.status).toBe('pending');
      // Whapi's echo of the hosting number also finds a failed one (267).
      expect(await sending(lost, null)).toMatchObject({ status: 'failed' });
    });

    it('was sent when the echo came first', async () => {
      const { thrown } = await sending(lost, 'ali-phone', (store, id) =>
        store.settleSend(id, 'sent', 'wa-echo')
      );
      expect(thrown).toBeInstanceOf(SubmissionGroupSentNotRecordedError);
      expect(thrown).toMatchObject({ waMessageId: 'wa-echo' });
    });

    it('is refused all the same when the words were typed on the phone', async () => {
      const refusal = new WhapiError('not a member', 403);
      const { thrown } = await sending(refusal, 'ali-phone', (store, id) =>
        store.settleSend(id, 'sent', 'wa-typed')
      );
      expect(thrown).toBeInstanceOf(SubmissionGroupOwnNumberError);
    });
  });

  it('is not looked for when the person may not send', async () => {
    const ownNumber = vi.fn(async () => 'eve-phone');
    const s = setup({ ownNumber });
    const g = await opened(s);
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'eve', text: 'hi' })
    ).rejects.toMatchObject({ reason: 'SEND_NOT_ALLOWED' });
    expect(ownNumber).not.toHaveBeenCalled();
    expect(s.store.messages).toEqual([]);
  });
});

describe('SubmissionGroupService.sendFromCrm', () => {
  it('passes @mentions to WhatsApp beside the prefixed text', async () => {
    const s = setup();
    const g = await opened(s);
    await s.svc.sendFromCrm({
      groupId: g.id,
      userId: 'ali',
      text: '@971501234567 please check',
      mentions: ['971501234567'],
    });
    expect(s.api.of('sendGroupText').map((c) => c.args)).toEqual([
      [
        CH,
        g.waGroupId,
        'Ali (Agent): @971501234567 please check',
        ['971501234567'],
      ],
    ]);
  });

  it('each listed person sends from the hosting number, prefixed with their name and access label', async () => {
    const s = setup();
    const g = await opened(s);
    for (const u of ['ali', 'noor', 'sara'])
      await s.svc.sendFromCrm({ groupId: g.id, userId: u, text: 'hi' });
    expect(s.api.of('sendGroupText').map((c) => c.args)).toEqual([
      [CH, g.waGroupId, 'Ali (Agent): hi'],
      [CH, g.waGroupId, 'Noor (Coordinator): hi'],
      [CH, g.waGroupId, 'Sara (Team Lead): hi'],
    ]);
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual([
      'sent',
      'sent',
      'sent',
    ]);
  });

  it('refused: not on the list (an admin included), unknown user, ENDED; nothing stored or sent', async () => {
    const s = setup();
    const g = await opened(s);
    for (const u of ['eve', 'adam'])
      await expect(
        s.svc.sendFromCrm({ groupId: g.id, userId: u, text: 'x' })
      ).rejects.toMatchObject({ reason: 'SEND_NOT_ALLOWED' });
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'ghost', text: 'x' })
    ).rejects.toMatchObject({ reason: 'UNKNOWN_USER' });
    await s.store.end(g.id, 'FINAL_STATUS:APPROVED');
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
    ).rejects.toBeInstanceOf(SubmissionGroupSendRefusedError);
    expect(s.api.of('sendGroupText')).toEqual([]);
    expect(s.store.messages).toEqual([]);
  });

  it('consent refused at send: the row is settled blocked and SubmissionGroupSendBlockedError names the reason', async () => {
    const s = setup();
    const g = await opened(s);
    s.consent.answer = { allowed: false, phone: '1', reason: 'opted_out' };
    const err = await s.svc
      .sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubmissionGroupSendBlockedError);
    expect((err as SubmissionGroupSendBlockedError).reason).toBe('opted_out');
    expect(s.api.of('sendGroupText')).toEqual([]);
    expect(s.store.messages.map((m) => [m.sendStatus, m.waMessageId])).toEqual([
      ['blocked', null],
    ]);
  });

  it('352: an unlisted owner/admin sends as "Name (Manager)"; a listed one keeps the list label', async () => {
    const s = setup();
    const g = await opened(s);
    s.store.sendAdmins.set('eve', 'owner');
    s.store.sendAdmins.set('adam', 'admin');
    // Ali is an admin too, but on the list as an agent.
    s.store.sendAdmins.set('ali', 'admin');
    for (const u of ['eve', 'adam', 'ali'])
      await s.svc.sendFromCrm({ groupId: g.id, userId: u, text: 'hi' });
    expect(
      s.api.of('sendGroupText').map((c) => (c.args as string[])[2])
    ).toEqual(['Eve (Manager): hi', 'Adam (Manager): hi', 'Ali (Agent): hi']);
  });

  it.each(['get', 'sendLabel', 'beginSend'] as const)(
    '%s breaking before the row is stored: NotStored, nothing sent',
    async (method) => {
      const s = setup();
      const g = await opened(s);
      s.store[method] = async () => {
        throw new Error('db: connection reset');
      };
      const err = await s.svc
        .sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SubmissionGroupSendNotStoredError);
      expect(s.store.messages).toEqual([]);
      expect(s.api.of('sendGroupText')).toEqual([]);
    }
  );

  it('gateway error: the row is settled failed and the error reaches the caller', async () => {
    const s = setup();
    const g = await opened(s);
    s.api.fail.add('sendGroupText');
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
    ).rejects.toThrow(/sendGroupText failed/);
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['failed']);
  });

  it("gateway error after the echo already settled the row sent: SentNotRecorded with the echo's id, never a failure to resend", async () => {
    const s = setup();
    const g = await opened(s);
    s.api.sendGroupText = async () => {
      const [m] = s.store.messages;
      expect(await s.store.settleSend(m.id, 'sent', 'wa-echo')).toBe(true);
      throw new Error('sendGroupText: response lost');
    };
    const err = await s.svc
      .sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubmissionGroupSentNotRecordedError);
    expect(err).toMatchObject({
      messageId: s.store.messages[0].id,
      waMessageId: 'wa-echo',
    });
    expect(s.store.messages.map((m) => [m.sendStatus, m.waMessageId])).toEqual([
      ['sent', 'wa-echo'],
    ]);
  });

  it('gateway error, the echo lands between the re-read and the failed settle: still SentNotRecorded', async () => {
    const s = setup();
    const g = await opened(s);
    s.api.fail.add('sendGroupText');
    // The first read sees it pending; the echo settles it before 'failed'.
    const realState = s.store.sendState.bind(s.store);
    let reads = 0;
    s.store.sendState = async (mid) => {
      const state = await realState(mid);
      if (++reads === 1) {
        expect(await s.store.settleSend(mid, 'sent', 'wa-late')).toBe(true);
        return state; // still the pending snapshot taken before the echo
      }
      return state;
    };
    const err = await s.svc
      .sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubmissionGroupSentNotRecordedError);
    expect(err).toMatchObject({ waMessageId: 'wa-late' });
    expect(s.store.messages.map((m) => [m.sendStatus, m.waMessageId])).toEqual([
      ['sent', 'wa-late'],
    ]);
  });

  it('gateway error whose re-read fails: the row is settled failed and the gateway error reaches the caller', async () => {
    const s = setup();
    const g = await opened(s);
    s.api.fail.add('sendGroupText');
    s.store.sendState = async () => {
      throw new Error('read: connection reset');
    };
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
    ).rejects.toThrow(/sendGroupText failed/);
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['failed']);
  });

  /** Makes the next `n` settleSend(…, 'sent') calls throw before writing. */
  const failSentSettles = (store: FakeStore, n: number) => {
    const real = store.settleSend.bind(store);
    let left = n;
    store.settleSend = async (mid, status, wa) => {
      if (status === 'sent' && left > 0) {
        left--;
        throw new Error('settle: connection reset');
      }
      return real(mid, status, wa);
    };
  };

  it('a settle that throws after the gateway accepted is retried once and the send succeeds', async () => {
    const s = setup();
    const g = await opened(s);
    failSentSettles(s.store, 1);
    const out = await s.svc.sendFromCrm({
      groupId: g.id,
      userId: 'ali',
      text: 'x',
    });
    expect(s.api.of('sendGroupText')).toHaveLength(1);
    expect(s.store.messages.map((m) => [m.sendStatus, m.waMessageId])).toEqual([
      ['sent', out.waMessageId],
    ]);
  });

  it('a settle that fails twice is SubmissionGroupSentNotRecordedError naming both ids, sent once', async () => {
    const s = setup();
    const g = await opened(s);
    failSentSettles(s.store, 2);
    const err = await s.svc
      .sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubmissionGroupSentNotRecordedError);
    const [m] = s.store.messages;
    expect(err).toMatchObject({ messageId: m.id });
    expect(
      (err as SubmissionGroupSentNotRecordedError).waMessageId
    ).toBeTruthy();
    expect(s.api.of('sendGroupText')).toHaveLength(1);
    expect(m.sendStatus).toBe('pending');
  });

  it('a row no longer pending after the gateway accepted is SentNotRecorded too, never a plain failure', async () => {
    const s = setup();
    const g = await opened(s);
    s.store.settleSend = async () => false;
    const err = await s.svc
      .sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubmissionGroupSentNotRecordedError);
    expect(s.api.of('sendGroupText')).toHaveLength(1);
  });
  /** Whapi's echo (inbound.ts) settles the row with `waOf(id)` before the sender's own settle runs. */
  const echoSettlesFirst = (
    s: ReturnType<typeof setup>,
    waOf: (id: string) => string = (id) => id
  ) => {
    const real = s.api.sendGroupText.bind(s.api);
    s.api.sendGroupText = async (ch, wa, text) => {
      const r = await real(ch, wa, text);
      const [m] = s.store.messages;
      expect(await s.store.settleSend(m.id, 'sent', waOf(r.waMessageId))).toBe(
        true
      );
      return r;
    };
  };

  it("the echo settled the row before the sender's own settle: a success, not SentNotRecorded", async () => {
    const s = setup();
    const g = await opened(s);
    echoSettlesFirst(s);
    const out = await s.svc.sendFromCrm({
      groupId: g.id,
      userId: 'ali',
      text: 'x',
    });
    expect(s.store.messages.map((m) => [m.sendStatus, m.waMessageId])).toEqual([
      ['sent', out.waMessageId],
    ]);
    expect(s.api.of('sendGroupText')).toHaveLength(1);
  });

  it('a row settled sent with a different WhatsApp id is still SentNotRecorded', async () => {
    const s = setup();
    const g = await opened(s);
    echoSettlesFirst(s, () => 'wa-other');
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
    ).rejects.toBeInstanceOf(SubmissionGroupSentNotRecordedError);
  });
});

describe('SubmissionGroupService.endIfDue / sweep / archive', () => {
  it('end during send: close deferred while the begun send is pending; it settles sent, then the next call closes once', async () => {
    const s = setup();
    const g = await opened(s);
    let during: unknown;
    s.api.hook = async () => {
      during = await s.svc.endIfDue(due(g.id));
    };
    await s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'last' });
    expect(during).toEqual({
      ended: true,
      reason: 'FINAL_STATUS:FUNDED',
      closed: false,
      closeError: null,
      closeDeferred: true,
    });
    expect(s.api.of('closeGroup')).toEqual([]);
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['sent']);
    expect(await s.svc.endIfDue(due(g.id))).toMatchObject({ closed: true });
    await s.svc.endIfDue(due(g.id));
    expect(s.api.of('closeGroup').map((c) => c.args)).toEqual([
      [CH, g.waGroupId],
    ]);
  });

  it('gives up on people who cannot be removed a day after the close fell due', async () => {
    const t = { ms: Date.now() };
    const s = setup({ now: () => new Date(t.ms) });
    const g = await opened(s);
    s.api.fail.add('closeGroup');
    await s.svc.endIfDue(due(g.id));
    t.ms += CLOSE_GIVE_UP_MS - 60_000;
    s.api.fail.add('closeGroup');
    await s.svc.retryClose(g.id);
    t.ms += 5 * 60_000;
    expect(await s.svc.retryClose(g.id)).toMatchObject({ closed: true });
    expect(s.api.leaveAnyway).toEqual([false, false, true]);
  });

  it('close error recorded and retried by the next call', async () => {
    const s = setup();
    const g = await opened(s);
    s.api.fail.add('closeGroup');
    const first = await s.svc.endIfDue(due(g.id));
    expect(first).toMatchObject({ ended: true, closed: false });
    expect(first.closeError).toMatch(/closeGroup failed/);
    expect(s.store.groups.get(g.id)!.waCloseError).toMatch(/closeGroup/);
    expect(await s.svc.endIfDue(due(g.id))).toEqual({
      ended: false,
      reason: null,
      closed: true,
      closeError: null,
      closeDeferred: false,
    });
    expect(s.store.groups.get(g.id)!.waClosedAt).not.toBeNull();
  });

  it('endNow ends with the given reason and closes; on an ENDED group it only retries the close', async () => {
    const s = setup();
    const g = await opened(s);
    s.api.fail.add('closeGroup');
    const first = await s.svc.endNow(g.id, 'MANUAL');
    expect(first).toMatchObject({
      ended: true,
      reason: 'MANUAL',
      closed: false,
    });
    expect(s.store.groups.get(g.id)!).toMatchObject({
      status: 'ENDED',
      endReason: 'MANUAL',
    });
    expect(await s.svc.endNow(g.id, 'MANUAL')).toEqual({
      ended: false,
      reason: null,
      closed: true,
      closeError: null,
      closeDeferred: false,
    });
    expect(s.api.of('closeGroup')).toHaveLength(2);
  });

  it('retryClose closes an ENDED group once and never ends an ACTIVE one', async () => {
    const s = setup();
    const g = await opened(s);
    expect(await s.svc.retryClose(g.id)).toMatchObject({
      ended: false,
      closed: false,
    });
    expect(s.store.groups.get(g.id)!.status).toBe('ACTIVE');
    await s.store.end(g.id, 'MANUAL');
    expect(await s.svc.retryClose(g.id)).toMatchObject({ closed: true });
    await s.svc.retryClose(g.id);
    expect(s.api.of('closeGroup')).toHaveLength(1);
  });

  it('a disconnected number defers the close: not closed, no error recorded', async () => {
    const s = setup();
    const g = await opened(s);
    await s.store.end(g.id, 'MANUAL');
    const close = vi
      .spyOn(s.api, 'closeGroup')
      .mockRejectedValueOnce(new SubmissionGroupNumberDisconnectedError('w1'));
    expect(await s.svc.retryClose(g.id)).toMatchObject({
      closed: false,
      closeError: null,
      closeDeferred: true,
      numberDown: true,
    });
    const row = s.store.groups.get(g.id)!;
    expect([row.waClosedAt, row.waCloseError]).toEqual([null, null]);
    close.mockRestore();
    expect(await s.svc.retryClose(g.id)).toMatchObject({ closed: true });
  });

  it('a close says when it was the number that failed', async () => {
    const s = setup();
    const g = await opened(s);
    await s.store.end(g.id, 'MANUAL');
    const close = vi.spyOn(s.api, 'closeGroup');
    close.mockRejectedValueOnce(
      Object.assign(new Error('timed out'), { status: 503 })
    );
    expect((await s.svc.retryClose(g.id)).numberDown).toBe(true);
    close.mockRejectedValueOnce(
      Object.assign(new Error('not admin'), { status: 403 })
    );
    expect((await s.svc.retryClose(g.id)).numberDown).toBeUndefined();
  });

  it('not due: nothing ends', async () => {
    const s = setup();
    const g = await opened(s);
    expect(
      await s.svc.endIfDue({ ...due(g.id), status: 'IN_REVIEW' })
    ).toMatchObject({ ended: false, closed: false });
    expect(s.store.groups.get(g.id)!.status).toBe('ACTIVE');
  });

  it('stale pending swept to failed (a younger one is left), then the close proceeds', async () => {
    const s = setup();
    const g = await opened(s);
    const mid = await s.store.beginSend(g.id, 'ali', 'crashed', 'Ali: crashed');
    expect(await s.svc.endIfDue(due(g.id))).toMatchObject({
      closeDeferred: true,
    });
    const soon = new Date(Date.now() + 30_000);
    expect(
      await s.svc.sweepStalePending({ olderThanMs: 60_000, now: soon })
    ).toEqual({ failed: [] });
    const late = new Date(Date.now() + 61_000);
    expect(
      await s.svc.sweepStalePending({ olderThanMs: 60_000, now: late })
    ).toEqual({ failed: [mid] });
    expect(await s.svc.endIfDue(due(g.id))).toMatchObject({ closed: true });
  });

  it('archive: allowed views return messages and are audited; refused views are not', async () => {
    const s = setup();
    const g = await opened(s);
    await s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'docs' });
    expect(await s.svc.viewArchive({ groupId: g.id, userId: 'adam' })).toEqual({
      allowed: false,
    });
    await s.store.end(g.id, 'IDLE');
    expect(await s.svc.viewArchive({ groupId: g.id, userId: 'ali' })).toEqual({
      allowed: false,
    });
    const v = await s.svc.viewArchive({ groupId: g.id, userId: 'adam' });
    expect(v.allowed && v.messages.map((m) => m.prefixedBody)).toEqual([
      'Ali (Agent): docs',
    ]);
    const endedAt = s.store.groups.get(g.id)!.endedAt!.getTime();
    const day = (d: number) =>
      setup({ store: s.store, now: () => new Date(endedAt + d * DAY) });
    expect(
      (await day(59).svc.viewArchive({ groupId: g.id, userId: 'sara' })).allowed
    ).toBe(true);
    expect(
      (await day(61).svc.viewArchive({ groupId: g.id, userId: 'noor' })).allowed
    ).toBe(false);
    expect(s.store.audit.map((a) => a.userId)).toEqual(['adam', 'sara']);
  });

  it('a negative or fractional archive window is refused at construction', () => {
    for (const w of [-1, 1.5])
      expect(
        () =>
          new SubmissionGroupService({
            store: new FakeStore(),
            api: new FakeApi(),
            consent: async () => ({ allowed: true, phone: '1' }),
            displayName: async () => 'x',
            archiveSupervisorWindowDays: w,
          })
      ).toThrow(/windowDays/);
  });
});

describe('a group detached by 115 (its number or contact was deleted)', () => {
  const detach = (
    s: ReturnType<typeof setup>,
    id: string,
    patch: Partial<Pick<SubmissionGroup, 'channelId' | 'contactId'>>
  ) => s.store.groups.set(id, { ...s.store.groups.get(id)!, ...patch });

  it('send is refused before anything is stored: NUMBER_REMOVED, then CONTACT_REMOVED', async () => {
    const s = setup();
    const g = await opened(s);
    detach(s, g.id, { channelId: null });
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
    ).rejects.toMatchObject({ reason: 'NUMBER_REMOVED' });
    detach(s, g.id, { channelId: CH, contactId: null });
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
    ).rejects.toMatchObject({ reason: 'CONTACT_REMOVED' });
    expect(s.store.messages).toEqual([]);
    expect(s.api.of('sendGroupText')).toEqual([]);
  });

  it('a pending group without a number is not created and not claimed', async () => {
    const s = setup();
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow();
    const [g] = [...s.store.groups.values()];
    detach(s, g.id, { channelId: null });
    const r = await s.svc.retryOne(g.id);
    expect(r).toMatchObject({
      consentRequired: false,
      group: { waGroupId: null },
    });
    expect(s.api.of('createGroup')).toHaveLength(1);
    expect(s.store.claims.size).toBe(0);
  });

  it('an ENDED group without a number reports number_removed and records nothing', async () => {
    const s = setup();
    const g = await opened(s);
    detach(s, g.id, { channelId: null });
    const r = await s.svc.endIfDue(due(g.id));
    expect(r).toMatchObject({
      ended: true,
      closed: false,
      closeError: 'number_removed',
    });
    expect(s.api.of('closeGroup')).toEqual([]);
    expect(s.store.groups.get(g.id)!.waCloseError).toBeNull();
  });
});

describe('a submission without a WhatsApp group (136, waMode none)', () => {
  const openNone = (s: ReturnType<typeof setup>, ref = 'S-N') =>
    s.svc.openForSubmission({
      accountId: ACC,
      submissionRef: ref,
      contactId: 'c-1',
      channelId: null,
      waMode: 'none',
      subject: `Case ${ref}`,
      coordinatorPhone: '971500000009',
      access: ACCESS,
      keyId: null,
      customerName: null,
    });
  const openedNone = async (s: ReturnType<typeof setup>) => {
    const r = await openNone(s);
    if (r.consentRequired) throw new Error('unexpected consentRequired');
    return r.group;
  };

  it('opens the record only: no consent check, no gateway call, no invite', async () => {
    const s = setup();
    s.consent.answer = { allowed: false, phone: '1', reason: 'opted_out' };
    const r = await openNone(s);
    expect(r).toMatchObject({
      consentRequired: false,
      created: true,
      inviteLink: null,
      group: { waMode: 'none', channelId: null, waGroupId: null },
    });
    expect(r).toMatchObject({ refusedParticipants: [] });
    expect(s.consent.asked).toBe(0);
    expect(s.api.calls).toEqual([]);
    expect(s.store.claims.size).toBe(0);
    const again = await openNone(s);
    expect(again).toMatchObject({ created: false });
    expect(s.api.calls).toEqual([]);
  });

  it('retryOne leaves it alone', async () => {
    const s = setup();
    const g = await openedNone(s);
    const r = await s.svc.retryOne(g.id);
    expect(r).toMatchObject({ consentRequired: false, created: false });
    expect(s.api.calls).toEqual([]);
    expect(s.store.claims.size).toBe(0);
  });

  it('send is refused NO_WHATSAPP_GROUP before anything is stored', async () => {
    const s = setup();
    const g = await openedNone(s);
    const begin = vi.spyOn(s.store, 'beginSend');
    await expect(
      s.svc.sendFromCrm({ groupId: g.id, userId: 'ali', text: 'x' })
    ).rejects.toMatchObject({ reason: 'NO_WHATSAPP_GROUP' });
    expect(begin).not.toHaveBeenCalled();
    expect(s.store.messages).toEqual([]);
    expect(s.api.of('sendGroupText')).toEqual([]);
  });

  it('endIfDue ends it and never calls closeGroup', async () => {
    const s = setup();
    const g = await openedNone(s);
    const r = await s.svc.endIfDue(due(g.id));
    expect(r).toEqual({
      ended: true,
      reason: 'FINAL_STATUS:FUNDED',
      closed: false,
      closeError: null,
      closeDeferred: false,
    });
    expect(s.store.groups.get(g.id)!.status).toBe('ENDED');
    expect(s.api.of('closeGroup')).toEqual([]);
  });
});

describe('SubmissionGroupService.sendSystem (170)', () => {
  const welcome = (groupId: string) => ({
    groupId,
    kind: 'welcome' as const,
    key: 'welcome',
    text: 'Hello 👋',
  });

  it('stores the row, then sends the text unprefixed and settles it sent', async () => {
    const s = setup();
    const g = await opened(s);
    const asked = s.consent.asked;
    const r = await s.svc.sendSystem(welcome(g.id));
    expect(r).toEqual({
      status: 'sent',
      messageId: expect.any(String),
      waMessageId: expect.stringMatching(/^wamid-/),
    });
    expect(s.api.of('sendGroupText').map((c) => c.args)).toEqual([
      [CH, g.waGroupId, 'Hello 👋'],
    ]);
    expect(s.store.messages).toMatchObject([
      { senderUserId: null, systemKind: 'welcome', sendStatus: 'sent' },
    ]);
    expect(s.consent.asked).toBe(asked + 1);
  });

  it('a repeated key is a duplicate: nothing new stored or sent', async () => {
    const s = setup();
    const g = await opened(s);
    const first = await s.svc.sendSystem(welcome(g.id));
    const again = await s.svc.sendSystem(welcome(g.id));
    expect(again).toEqual({
      status: 'duplicate',
      messageId: first.status === 'sent' ? first.messageId : '',
      sendStatus: 'sent',
    });
    expect(s.api.of('sendGroupText')).toHaveLength(1);
    expect(s.store.messages).toHaveLength(1);
  });

  it('a refusal stores and sends nothing', async () => {
    const s = setup();
    const g = await opened(s);
    await s.svc.endNow(g.id, 'MANUAL');
    expect(await s.svc.sendSystem(welcome(g.id))).toEqual({
      status: 'refused',
      code: 'ENDED',
    });
    expect(s.api.of('sendGroupText')).toEqual([]);
    expect(s.store.messages).toEqual([]);
  });

  it('consent refused: the row is settled blocked and nothing is sent', async () => {
    const s = setup();
    const g = await opened(s);
    s.consent.answer = { allowed: false, phone: null, reason: 'opted_out' };
    expect(await s.svc.sendSystem(welcome(g.id))).toEqual({
      status: 'blocked',
      reason: 'opted_out',
    });
    expect(s.api.of('sendGroupText')).toEqual([]);
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['blocked']);
  });

  it('a gateway error settles the row failed and is rethrown', async () => {
    const s = setup();
    const g = await opened(s);
    s.api.fail.add('sendGroupText');
    await expect(s.svc.sendSystem(welcome(g.id))).rejects.toThrow(
      /sendGroupText failed/
    );
    expect(s.store.messages.map((m) => m.sendStatus)).toEqual(['failed']);
  });

  it.each([
    ['a timeout', new WhapiError('timed out', 503)],
    ['a gateway 5xx', new WhapiError('bad gateway', 500)],
    ['a lost connection', new Error('socket hang up')],
  ])('%s may have gone out: Unconfirmed', async (_what, cause) => {
    const s = setup();
    const g = await opened(s);
    s.api.sendGroupText = async () => {
      throw cause;
    };
    const err = await s.svc.sendSystem(welcome(g.id)).catch((e) => e);
    expect(err).toBeInstanceOf(SubmissionGroupSendUnconfirmedError);
    expect(err).toMatchObject({ messageId: s.store.messages[0].id, cause });
  });

  it.each([
    ['a gateway 4xx', new WhapiError('not a member', 403)],
    ['a removed number', new SubmissionGroupChannelError('ch-1')],
    [
      'a number that could not be read',
      new SubmissionGroupNotAttemptedError(new Error('read failed')),
    ],
  ])('%s sent nothing: SystemNotSent', async (_what, cause) => {
    const s = setup();
    const g = await opened(s);
    s.api.sendGroupText = async () => {
      throw cause;
    };
    const err = await s.svc.sendSystem(welcome(g.id)).catch((e) => e);
    expect(err).toBeInstanceOf(SubmissionGroupSystemNotSentError);
    expect(err).toMatchObject({ messageId: s.store.messages[0].id, cause });
    expect(s.store.messages[0].sendStatus).toBe('failed');
  });

  it('a failed read, or a beforeGateway that throws, stops it before the gateway: SystemNotSent', async () => {
    const boom = new Error('read: connection reset');
    for (const how of ['get', 'consent', 'hook'] as const) {
      const s = setup();
      const g = await opened(s);
      if (how === 'get') {
        s.store.get = async () => {
          throw boom;
        };
      }
      if (how === 'consent') s.consent.error = boom;
      const err = await s.svc
        .sendSystem({
          ...welcome(g.id),
          beforeGateway: async () => {
            if (how === 'hook') throw boom;
          },
        })
        .catch((e) => e);
      expect(err).toBeInstanceOf(SubmissionGroupSystemNotSentError);
      expect(err).toMatchObject({
        messageId: s.store.messages[0].id,
        cause: boom,
      });
      expect(s.store.messages[0].sendStatus).toBe('failed');
      expect(s.api.of('sendGroupText')).toEqual([]);
    }
  });

  it('beforeGateway is told the stored message, before the gateway is called', async () => {
    const s = setup();
    const g = await opened(s);
    const seen: unknown[] = [];
    await s.svc.sendSystem({
      ...welcome(g.id),
      beforeGateway: async (id) => {
        seen.push(id, s.api.of('sendGroupText').length);
      },
    });
    expect(seen).toEqual([s.store.messages[0].id, 0]);
  });
});

describe('SubmissionGroupService.sendWelcomeIfDue (170)', () => {
  it('sends the welcome text once, keyed welcome', async () => {
    const s = setup();
    const g = await opened(s);
    const r = await s.svc.sendWelcomeIfDue(g.id);
    expect(r).toMatchObject({ status: 'sent' });
    expect(s.store.messages).toMatchObject([
      { systemKind: 'welcome', sendStatus: 'sent' },
    ]);
    expect(s.api.of('sendGroupText')[0].args[2]).toMatch(
      /^Hello 👋\n\nThis group is for your application with Taamul Credit\./
    );
    expect(await s.svc.sendWelcomeIfDue(g.id)).toMatchObject({
      status: 'duplicate',
    });
    expect(s.api.of('sendGroupText')).toHaveLength(1);
  });

  it('uses the welcomeDetails dep for the product and bank', async () => {
    const s = setup({
      welcomeDetails: async () => ({ product: 'Loan', bankName: 'ADCB' }),
    });
    const g = await opened(s);
    await s.svc.sendWelcomeIfDue(g.id);
    expect(s.api.of('sendGroupText')[0].args[2]).toContain(
      '*Loan* application with *ADCB*'
    );
  });

  it('returns null for an ENDED group, a none-mode group and one not ready', async () => {
    const s = setup();
    const ended = await opened(s, 'S-1');
    s.store.groups.get(ended.id)!.status = 'ENDED';
    const none = await opened(s, 'S-2');
    s.store.groups.get(none.id)!.waMode = 'none';
    const pending = await opened(s, 'S-3');
    s.store.groups.get(pending.id)!.waGroupId = null;
    for (const id of [ended.id, none.id, pending.id])
      expect(await s.svc.sendWelcomeIfDue(id)).toBeNull();
    expect(s.api.of('sendGroupText')).toEqual([]);
    expect(await s.svc.sendWelcomeIfDue('missing')).toBeNull();
  });

  it('swallows a failing send', async () => {
    const s = setup();
    const g = await opened(s);
    s.api.fail.add('sendGroupText');
    expect(await s.svc.sendWelcomeIfDue(g.id)).toBeNull();
  });
});

describe('the 2-day close hold (170)', () => {
  it('defers the WhatsApp close while the hold is in the future, closes once it has passed', async () => {
    let now = new Date('2026-11-03T10:00:00Z');
    const s = setup({ now: () => now });
    const g = await opened(s);
    s.store.holds.set(g.id, new Date('2026-11-05T10:00:00Z'));
    expect(await s.svc.endIfDue(due(g.id))).toEqual({
      ended: true,
      reason: 'FINAL_STATUS:FUNDED',
      closed: false,
      closeError: null,
      closeDeferred: true,
    });
    expect(await s.svc.retryClose(g.id)).toMatchObject({
      closed: false,
      closeDeferred: true,
    });
    expect(s.api.of('closeGroup')).toEqual([]);
    now = new Date('2026-11-05T10:00:01Z');
    expect(await s.svc.retryClose(g.id)).toMatchObject({ closed: true });
    expect(s.api.of('closeGroup')).toHaveLength(1);
  });

  it('an unreadable hold keeps the group open', async () => {
    const s = setup();
    const g = await opened(s);
    s.store.holds.set(g.id, () => {
      throw new Error('db down');
    });
    expect(await s.svc.endNow(g.id, 'CASE_FINAL')).toMatchObject({
      ended: true,
      closed: false,
      closeDeferred: true,
    });
    expect(s.api.of('closeGroup')).toEqual([]);
  });
});

describe('invite for a customer WhatsApp refused', () => {
  const PHONE = '971500000001';
  const LINK = 'https://chat.whatsapp.com/CODE1';
  const later = () => new Date(Date.now() + DAY);
  const refusing = (o: Parameters<typeof setup>[0] = {}) => {
    const s = setup(o);
    s.api.refused = [PHONE];
    s.api.link = LINK;
    return s;
  };
  /** A group whose first createGroup failed, so it is pending. */
  const pending = async (s: ReturnType<typeof setup>) => {
    s.api.fail.add('createGroup');
    await expect(s.open()).rejects.toThrow('createGroup failed');
    return [...s.store.groups.values()][0];
  };

  it('sends once on a first create and answers the recorded group', async () => {
    const s = refusing();
    const r = await s.open();
    expect(s.api.of('sendInvite')).toEqual([
      { method: 'sendInvite', args: [CH, 'CODE1', PHONE] },
    ]);
    expect(s.store.invites).toEqual([
      { groupId: expect.any(String), sent: true, error: null },
    ]);
    expect(r).toMatchObject({
      inviteSent: true,
      refusedParticipants: [PHONE],
      group: { waGroupId: expect.any(String), inviteLink: LINK },
    });
    if (r.consentRequired) throw new Error('unexpected consentRequired');
    expect(r.group.inviteSentAt).toBeInstanceOf(Date);
  });

  it('matches a refused JID by its digits', async () => {
    const s = refusing();
    s.api.refused = [`${PHONE}@s.whatsapp.net`];
    await s.open();
    expect(s.api.of('sendInvite')).toHaveLength(1);
  });

  it('sends nothing more on a repeat call', async () => {
    const s = refusing();
    await s.open();
    const again = await s.open();
    expect(again).toMatchObject({ inviteSent: false, refusedParticipants: [] });
    expect(s.api.of('sendInvite')).toHaveLength(1);
    expect(s.store.invites).toHaveLength(1);
  });

  it('invites from a group the cron created', async () => {
    const s = refusing({ now: later });
    const g = await pending(s);
    const input = { accountId: ACC, olderThanMs: 1000 };
    const r = await s.svc.retryPending(input);
    expect(r.created).toEqual([g.id]);
    expect(s.api.of('sendInvite')).toEqual([
      { method: 'sendInvite', args: [CH, 'CODE1', PHONE] },
    ]);
    expect(s.store.invites).toEqual([
      { groupId: g.id, sent: true, error: null },
    ]);
    await s.svc.retryPending(input);
    expect(s.api.of('sendInvite')).toHaveLength(1);
  });

  it('invites from a group the admin retry created', async () => {
    const s = refusing();
    const g = await pending(s);
    const r = await s.svc.retryOne(g.id);
    expect(r).toMatchObject({ inviteSent: true, refusedParticipants: [PHONE] });
    expect(s.api.of('sendInvite')).toHaveLength(1);
    expect(s.store.invites).toEqual([
      { groupId: g.id, sent: true, error: null },
    ]);
    await expect(s.svc.retryOne(g.id)).resolves.toMatchObject({
      inviteSent: false,
    });
    expect(s.api.of('sendInvite')).toHaveLength(1);
  });

  it('sends nothing when no one was refused', async () => {
    const s = setup();
    s.api.link = LINK;
    await expect(s.open()).resolves.toMatchObject({ inviteSent: false });
    expect(s.api.of('sendInvite')).toEqual([]);
    expect(s.store.invites).toEqual([]);
  });

  it('sends nothing when only a coordinator was refused', async () => {
    const s = refusing();
    s.api.refused = ['971500000009'];
    const r = await s.open('S-1', '971500000009');
    expect(r).toMatchObject({
      inviteSent: false,
      refusedParticipants: ['971500000009'],
    });
    expect(s.api.of('sendInvite')).toEqual([]);
    expect(s.store.invites).toEqual([]);
  });

  it('records a failed send and the create still succeeds', async () => {
    const s = refusing();
    s.api.inviteError = new Error('gateway down: secret');
    const r = await s.open();
    expect(r).toMatchObject({
      inviteSent: false,
      group: {
        waGroupId: expect.any(String),
        inviteSendError: 'The invite could not be sent',
      },
    });
    expect(s.store.invites).toEqual([
      {
        groupId: expect.any(String),
        sent: false,
        error: 'The invite could not be sent',
      },
    ]);
  });

  it('records a fixed category, never the gateway text, when WhatsApp refuses the invite', async () => {
    const s = refusing();
    s.api.inviteError = Object.assign(
      new Error('HTTP 403: token abc123 refused'),
      { status: 403 }
    );
    await s.open();
    expect(s.store.invites[0]).toMatchObject({
      sent: false,
      error: 'WhatsApp refused the invite',
    });
  });

  it('names a hosting number that is gone', async () => {
    const s = refusing();
    s.api.inviteError = new SubmissionGroupChannelError(CH);
    await s.open();
    expect(s.store.invites[0]).toMatchObject({
      sent: false,
      error: 'The hosting WhatsApp number is not available',
    });
  });

  it.each([null, 'https://evil.example/CODE1'])(
    'records the failure, and sends nothing, with no usable link (%s)',
    async (link) => {
      const s = refusing();
      s.api.link = link;
      await expect(s.open()).resolves.toMatchObject({ inviteSent: false });
      expect(s.api.of('sendInvite')).toEqual([]);
      expect(s.store.invites[0]).toMatchObject({
        sent: false,
        error: 'The group has no invite link',
      });
    }
  );

  it.each([
    [
      'withdrawn',
      () => ({ allowed: false, phone: PHONE, reason: 'opted_out' }),
      'The customer can no longer be contacted',
    ],
    [
      'unreadable',
      () => {
        throw new Error('db down');
      },
      'The invite could not be sent',
    ],
  ] as const)(
    'consent %s after createGroup: nothing is sent or recorded as sent',
    async (_n, after, reason) => {
      const s = refusing();
      const live: ConsentAnswer = { allowed: true, phone: PHONE };
      Object.defineProperty(s.consent, 'answer', {
        get: () => (s.api.of('createGroup').length ? after() : live),
      });
      const r = await s.open();
      expect(r).toMatchObject({ inviteSent: false });
      expect(s.api.of('sendInvite')).toEqual([]);
      expect(s.store.invites).toEqual([
        {
          groupId: expect.any(String),
          sent: false,
          error: reason,
        },
      ]);
    }
  );

  it('logs a failed record and still answers the send', async () => {
    const warn = vi.fn();
    const s = refusing({ logger: { warn } });
    s.store.noteInviteFails = true;
    const r = await s.open();
    expect(r).toMatchObject({
      inviteSent: true,
      group: { waGroupId: expect.any(String), inviteSentAt: null },
    });
    expect(warn).toHaveBeenCalledWith(
      'invite outcome could not be recorded',
      expect.objectContaining({ sent: true })
    );
  });

  it('never reaches an opted-out customer: the consent re-check stops the create', async () => {
    const s = refusing({ now: later });
    const g = await pending(s);
    s.api.calls = [];
    s.consent.answer = { allowed: false, phone: PHONE, reason: 'opted_out' };
    const r = await s.svc.retryPending({ accountId: ACC, olderThanMs: 1000 });
    expect(r.consentRequired).toEqual([g.id]);
    await expect(s.svc.retryOne(g.id)).resolves.toMatchObject({
      consentRequired: true,
    });
    expect(s.api.calls).toEqual([]);
    expect(s.store.invites).toEqual([]);
  });
});

describe('resendInvite', () => {
  const PHONE = '971500000001';
  const LINK = 'https://chat.whatsapp.com/CODE1';
  const NOW = new Date('2026-11-04T10:00:00Z');
  const MINUTE = 60_000;
  /** An open group with a WhatsApp group and no invite recorded. */
  const opened = async (o: Parameters<typeof setup>[0] = {}) => {
    const s = setup({ now: () => NOW, ...o });
    s.store.claimNow = NOW;
    s.api.link = LINK;
    await s.open();
    s.api.calls = [];
    const g = [...s.store.groups.values()][0];
    return { s, g };
  };

  it('sends the stored link to the consent phone and answers the recorded group', async () => {
    const { s, g } = await opened();
    s.consent.answer = { allowed: true, phone: '971500000099' };
    const r = await s.svc.resendInvite(g.id);
    expect(s.api.calls).toEqual([
      { method: 'sendInvite', args: [CH, 'CODE1', '971500000099'] },
    ]);
    expect(s.store.invites).toEqual([
      { groupId: g.id, sent: true, error: null },
    ]);
    if (r.status !== 'sent') throw new Error('expected sent');
    expect(r.group.inviteSentAt).toBeInstanceOf(Date);
  });

  it.each([
    ['empty', null],
    ['unusable', 'https://example.com/CODE1'],
  ])(
    'fetches the link when the stored one is %s, and does not store it',
    async (_n, stored) => {
      const { s, g } = await opened();
      g.inviteLink = stored;
      await expect(s.svc.resendInvite(g.id)).resolves.toMatchObject({
        status: 'sent',
      });
      expect(s.api.calls).toEqual([
        { method: 'getInviteLink', args: [CH, g.waGroupId] },
        { method: 'sendInvite', args: [CH, 'FETCHED', PHONE] },
      ]);
      expect(s.store.groups.get(g.id)?.inviteLink).toBe(stored);
    }
  );

  it.each([
    ['not_active', { status: 'ENDED' }],
    ['no_whatsapp', { waMode: 'none' }],
    ['no_group_yet', { waGroupId: null }],
    ['detached', { channelId: null }],
    ['detached', { contactId: null }],
  ])(
    'refuses %s without asking consent or the gateway',
    async (code, patch) => {
      const { s, g } = await opened();
      Object.assign(g, patch);
      const asked = s.consent.asked;
      await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
        status: 'refused',
        code,
      });
      expect(s.consent.asked).toBe(asked);
      expect(s.api.calls).toEqual([]);
      expect(s.store.invites).toEqual([]);
    }
  );

  it('refuses a group that is gone', async () => {
    await expect(setup().svc.resendInvite('nope')).resolves.toEqual({
      status: 'refused',
      code: 'not_active',
    });
  });

  it.each(['opted_out', 'do_not_contact'] as const)(
    'sends nothing to a customer marked %s',
    async (reason) => {
      const { s, g } = await opened();
      s.consent.answer = { allowed: false, phone: PHONE, reason };
      await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
        status: 'refused',
        code: reason,
      });
      expect(s.api.calls).toEqual([]);
      expect(s.store.invites).toEqual([]);
    }
  );

  it('refuses a contact with no phone', async () => {
    const { s, g } = await opened();
    s.consent.answer = { allowed: false, phone: null };
    await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
      status: 'refused',
      code: 'no_phone',
    });
    expect(s.api.calls).toEqual([]);
  });

  it('holds a resend for 10 minutes after the last invite went out', async () => {
    const { s, g } = await opened();
    g.inviteSentAt = new Date(NOW.getTime() - 10 * MINUTE + 1);
    await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
      status: 'refused',
      code: 'too_soon',
    });
    expect(s.api.calls).toEqual([]);
    expect(s.store.invites).toEqual([]);

    g.inviteSentAt = new Date(NOW.getTime() - 10 * MINUTE);
    await expect(s.svc.resendInvite(g.id)).resolves.toMatchObject({
      status: 'sent',
    });
  });

  it('a failed attempt spends the window too: it may have reached the customer', async () => {
    const { s, g } = await opened();
    s.api.inviteError = new Error('down');
    await s.svc.resendInvite(g.id);
    s.api.inviteError = null;
    await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
      status: 'refused',
      code: 'too_soon',
    });
    expect(s.api.of('sendInvite')).toHaveLength(1);
  });

  it('asks for the 10-minute window just before the gateway, and not on a refusal', async () => {
    const { s, g } = await opened();
    s.consent.answer = { allowed: false, phone: PHONE, reason: 'opted_out' };
    await s.svc.resendInvite(g.id);
    expect(s.store.claimCalls).toEqual([]);
    s.consent.answer = { allowed: true, phone: PHONE };
    await s.svc.resendInvite(g.id);
    expect(s.store.claimCalls).toEqual([{ groupId: g.id, seconds: 600 }]);
  });

  it('two simultaneous resends send once', async () => {
    const { s, g } = await opened();
    const [a, b] = await Promise.all([
      s.svc.resendInvite(g.id),
      s.svc.resendInvite(g.id),
    ]);
    expect([a.status, b.status].sort()).toEqual(['refused', 'sent']);
    expect(s.api.of('sendInvite')).toHaveLength(1);
  });

  it('refuses a customer already in the group, before consent and the gateway', async () => {
    const { s, g } = await opened();
    g.customerMembership = 'joined';
    const asked = s.consent.asked;
    await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
      status: 'refused',
      code: 'already_joined',
    });
    expect(s.consent.asked).toBe(asked);
    expect(s.store.claimCalls).toEqual([]);
    expect(s.api.calls).toEqual([]);
  });

  it('records a refused send and answers its plain reason, never the raw error', async () => {
    const { s, g } = await opened();
    s.api.inviteError = Object.assign(new Error('token secret'), {
      status: 403,
    });
    const reason = 'WhatsApp refused the invite';
    await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
      status: 'failed',
      reason,
    });
    expect(s.store.invites).toEqual([
      { groupId: g.id, sent: false, error: reason },
    ]);
  });

  it('a failed link fetch sends nothing and is recorded the same way', async () => {
    const { s, g } = await opened();
    g.inviteLink = null;
    s.api.fetchLinkError = new SubmissionGroupChannelError(CH);
    const reason = 'The hosting WhatsApp number is not available';
    await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
      status: 'failed',
      reason,
    });
    expect(s.api.of('sendInvite')).toEqual([]);
    expect(s.store.invites).toEqual([
      { groupId: g.id, sent: false, error: reason },
    ]);
  });

  it('a fetched link that is no invite link sends nothing', async () => {
    const { s, g } = await opened();
    g.inviteLink = null;
    s.api.fetchedLink = 'https://example.com/x';
    const reason = 'The group has no invite link';
    await expect(s.svc.resendInvite(g.id)).resolves.toEqual({
      status: 'failed',
      reason,
    });
    expect(s.api.of('sendInvite')).toEqual([]);
    expect(s.store.invites).toEqual([
      { groupId: g.id, sent: false, error: reason },
    ]);
  });

  it('answers sent when only the record failed, since the send happened', async () => {
    const { s, g } = await opened();
    s.store.noteInviteFails = true;
    await expect(s.svc.resendInvite(g.id)).resolves.toMatchObject({
      status: 'sent',
      group: { id: g.id, inviteSentAt: null },
    });
    expect(s.api.of('sendInvite')).toHaveLength(1);
  });
});

describe('addNumber (211)', () => {
  it('adds through the gateway and settles added', async () => {
    const s = setup();
    const r = await s.svc.addNumber('g-1', 'ali', '971501234567');
    expect(r).toEqual({ status: 'added' });
    expect(s.store.addBegun).toEqual([
      { groupId: 'g-1', userId: 'ali', phone: '971501234567' },
    ]);
    expect(s.api.calls).toEqual([
      {
        method: 'addParticipant',
        args: ['ch-x', 'wa-x@g.us', '971501234567'],
      },
    ]);
    expect(s.store.addSettles).toEqual([
      { id: 'add-1', status: 'added', error: null },
    ]);
  });

  it('answers a refusal from SQL without calling the gateway', async () => {
    const s = setup();
    s.store.addBegin = { ok: false, code: 'opted_out' };
    const r = await s.svc.addNumber('g-1', 'ali', '971501234567');
    expect(r).toEqual({ status: 'not_allowed', code: 'opted_out' });
    expect(s.api.calls).toEqual([]);
    expect(s.store.addSettles).toEqual([]);
  });

  it('hands back the stored invite link when WhatsApp refuses, sending nothing', async () => {
    const s = setup();
    s.store.addBegin = {
      ok: true,
      id: 'add-1',
      channelId: 'ch-x',
      waGroupId: 'wa-x@g.us',
      inviteLink: 'https://chat.whatsapp.com/STORED',
    };
    s.api.addOutcome = 'refused';
    const r = await s.svc.addNumber('g-1', 'ali', '971501234567');
    expect(r).toEqual({
      status: 'refused',
      inviteLink: 'https://chat.whatsapp.com/STORED',
    });
    expect(s.store.addSettles[0].status).toBe('refused');
    expect(s.api.calls.map((c) => c.method)).toEqual(['addParticipant']);
  });

  it('fetches the link when none is stored, and survives that failing', async () => {
    const s = setup();
    s.api.addOutcome = 'refused';
    expect(await s.svc.addNumber('g-1', 'ali', '971501234567')).toEqual({
      status: 'refused',
      inviteLink: s.api.fetchedLink,
    });
    s.api.fetchLinkError = new Error('down');
    expect(await s.svc.addNumber('g-1', 'ali', '971501234567')).toEqual({
      status: 'refused',
      inviteLink: null,
    });
  });

  it('settles failed when the gateway throws, and still answers if the settle fails', async () => {
    const s = setup();
    s.api.addError = new Error('timeout');
    const r = await s.svc.addNumber('g-1', 'ali', '971501234567');
    // It may be in the group: never worded as "try again".
    expect(r).toEqual({ status: 'unconfirmed' });
    expect(s.store.addSettles).toEqual([
      { id: 'add-1', status: 'failed', error: 'timeout' },
    ]);
    s.store.addSettleFails = true;
    s.api.addError = null;
    expect(await s.svc.addNumber('g-1', 'ali', '971501234567')).toEqual({
      status: 'added',
    });
  });

  it('is failed only when the number was certainly not added', async () => {
    const s = setup();
    for (const err of [
      new SubmissionGroupNotAttemptedError(new Error('not_admin')),
      new WhapiError('no', 403),
      new SubmissionGroupChannelError(CH),
    ]) {
      s.api.addError = err;
      const r = await s.svc.addNumber('g-1', 'ali', '971501234567');
      expect(r.status).toBe('failed');
    }
  });

  it('tells the staff-number hook which group and phone were added', async () => {
    const joined = vi.fn().mockResolvedValue(undefined);
    const s = setup({ staffNumberJoined: joined });
    expect(await s.svc.addNumber('g-1', 'ali', '971501234567')).toEqual({
      status: 'added',
    });
    expect(joined).toHaveBeenCalledTimes(1);
    expect(joined).toHaveBeenCalledWith('g-1', '971501234567');
  });

  it('still answers added when the staff-number hook throws', async () => {
    const joined = vi.fn().mockRejectedValue(new Error('grant failed'));
    const s = setup({ staffNumberJoined: joined });
    expect(await s.svc.addNumber('g-1', 'ali', '971501234567')).toEqual({
      status: 'added',
    });
    expect(joined).toHaveBeenCalledTimes(1);
  });

  it('does not call the staff-number hook when the add is refused', async () => {
    const joined = vi.fn();
    const s = setup({ staffNumberJoined: joined });
    s.api.addOutcome = 'refused';
    const r = await s.svc.addNumber('g-1', 'ali', '971501234567');
    expect(r.status).toBe('refused');
    expect(joined).not.toHaveBeenCalled();
  });
});
