import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  GroupCreateUnsupportedError,
  GroupsUnsupportedError,
} from '@/lib/whatsapp/groups';
import { OpenWAError } from '@/lib/whatsapp/openwa-api';
import { WhapiError } from '@/lib/whatsapp/whapi-api';

const h = vi.hoisted(() => ({
  loadChannels: vi.fn(),
  createGroup: vi.fn(),
  findGroupsNamed: vi.fn(),
  getInviteLink: vi.fn(),
  sendGroupText: vi.fn(),
  sendGroupMedia: vi.fn(),
  sendInviteLink: vi.fn(),
  getGroup: vi.fn(),
  /** Whether the numbers behind hidden ids were asked for. */
  withPhones: vi.fn(),
  contactLid: vi.fn(),
  removeParticipants: vi.fn(),
  leaveGroup: vi.fn(),
  addParticipants: vi.fn(),
}));

vi.mock('@/lib/whatsapp/channels', () => ({ loadChannels: h.loadChannels }));
vi.mock('@/lib/whatsapp/openwa-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/openwa-api')>()),
  getContactLid: h.contactLid,
}));
vi.mock('@/lib/whatsapp/groups', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/groups')>()),
  createGroup: h.createGroup,
  findGroupsNamed: h.findGroupsNamed,
  getInviteLink: h.getInviteLink,
  sendGroupText: h.sendGroupText,
  sendGroupMedia: h.sendGroupMedia,
  sendInviteLink: h.sendInviteLink,
  getGroup: h.getGroup,
  getGroupWithPhones: (args: unknown) => {
    h.withPhones(args);
    return h.getGroup(args);
  },
  removeParticipants: h.removeParticipants,
  leaveGroup: h.leaveGroup,
  addParticipants: h.addParticipants,
}));

import {
  createWhapiGroupsApi,
  SubmissionGroupChannelError,
} from './whapi-groups-api';
import {
  SubmissionGroupNotAttemptedError,
  SubmissionGroupNumberDisconnectedError,
  SubmissionGroupNumberUnableError,
} from './service';
import {
  closeRemainingText,
  NUMBER_DOWN_TEXT,
  SubmissionGroupCloseIncompleteError,
} from './wa-errors';

const admin = {} as SupabaseClient;
const WA_GROUP = '120363000000000001@g.us';
const whapi = {
  id: 'cfg-1',
  accountId: 'acc-1',
  provider: 'whapi',
  wabaId: '+971 50 000 0000',
  accessToken: 'tok',
};
/** A company phone on the other gateway (476). */
const shop = { ...whapi, id: 'shop', provider: 'openwa', isPersonal: false };
const api = () => createWhapiGroupsApi(admin, 'acc-1');
const identity = (waId: string) => ({ jid: `${waId}@s.whatsapp.net`, waId });

beforeEach(() => {
  vi.clearAllMocks();
  h.loadChannels.mockResolvedValue([
    whapi,
    { ...whapi, id: 'cfg-meta', provider: 'meta' },
  ]);
  h.createGroup.mockResolvedValue({
    group: { id: WA_GROUP },
    added: [identity('971501234567')],
    refused: [identity('971550000002')],
    notAttempted: [],
    invalid: ['bogus'],
    error: null,
  });
  h.getInviteLink.mockResolvedValue({
    code: 'ABC',
    link: 'https://chat.whatsapp.com/ABC',
  });
  h.removeParticipants.mockResolvedValue({ processed: [], failed: [] });
  h.getGroup.mockResolvedValue({
    id: WA_GROUP,
    participants: [
      { ...identity('971500000000'), role: 'superadmin' },
      { ...identity('971501234567'), role: 'member' },
      { jid: '99999@lid', waId: null, role: 'member' },
    ],
  });
});

describe('findCreatedGroups', () => {
  const since = new Date(1_800_000_000_000);
  const g = (o: object = {}) => ({
    id: WA_GROUP,
    createdAt: 1_800_000_010,
    createdBy: identity('971500000000'),
    terminated: false,
    participants: [
      { ...identity('971500000000'), role: 'superadmin' },
      { ...identity('971501234567'), role: 'member' },
    ],
    ...o,
  });
  const find = () => api().findCreatedGroups('cfg-1', 'Case 1', since);

  it('answers our group with its members, read from the group itself', async () => {
    h.findGroupsNamed.mockResolvedValue([g({ participants: [] })]);
    h.getGroup.mockResolvedValue(g());
    expect(await find()).toEqual([
      {
        waGroupId: WA_GROUP,
        owned: true,
        ownerUnknown: false,
        createdAt: new Date(1_800_000_010_000),
        others: ['971501234567'],
      },
    ]);
  });

  it('skips a group made earlier, by someone else, ended, or that we have left', async () => {
    h.findGroupsNamed.mockResolvedValue([g({ createdAt: 1_799_999_999 })]);
    expect(await find()).toEqual([]);
    expect(h.getGroup).not.toHaveBeenCalled();
    h.findGroupsNamed.mockResolvedValue([g()]);
    for (const o of [
      { createdBy: identity('971507777777') },
      { terminated: true },
      { participants: [{ ...identity('971501234567'), role: 'member' }] },
    ]) {
      h.getGroup.mockResolvedValue(g(o));
      expect(await find()).toEqual([]);
    }
  });

  it('calls a group with a hidden creator ours only when our number owns it', async () => {
    const hidden = { waId: null, jid: '123@lid' };
    h.findGroupsNamed.mockResolvedValue([g({ createdBy: hidden })]);
    h.getGroup.mockResolvedValue(g({ createdBy: hidden }));
    expect(await find()).toMatchObject([{ owned: true }]);
    h.getGroup.mockResolvedValue(
      g({
        createdBy: hidden,
        participants: [
          { ...hidden, role: 'superadmin' },
          { ...identity('971500000000'), role: 'member' },
        ],
      })
    );
    // Our number is a plain member: certainly not ours.
    expect(await find()).toMatchObject([{ owned: false, ownerUnknown: false }]);
  });

  it('calls no group ours while our own number is unknown', async () => {
    h.findGroupsNamed.mockResolvedValue([g()]);
    for (const o of [{}, { createdBy: identity('971507777777') }]) {
      h.loadChannels.mockResolvedValue([{ ...whapi, wabaId: null }]);
      h.getGroup.mockResolvedValue(g(o));
      expect(await find()).toMatchObject([
        { owned: false, ownerUnknown: true },
      ]);
    }
    // Stored by the health check since the channel was first read.
    h.loadChannels
      .mockResolvedValueOnce([{ ...whapi, wabaId: null }])
      .mockResolvedValue([whapi]);
    h.getGroup.mockResolvedValue(g());
    expect(await find()).toMatchObject([{ owned: true }]);
  });

  it('knows our number by a hidden id only when an entry gives both', async () => {
    const lid = { jid: '123@lid', waId: null };
    const customer = { ...identity('971501234567'), role: 'member' };
    h.findGroupsNamed.mockResolvedValue([
      g({ createdBy: lid, participants: [] }),
    ]);
    h.getGroup.mockResolvedValue(
      g({
        createdBy: lid,
        participants: [
          { jid: '123@lid', waId: '971500000000', role: 'admin' },
          customer,
        ],
      })
    );
    expect(await find()).toMatchObject([{ owned: true }]);
    h.getGroup.mockResolvedValue(
      g({
        createdBy: lid,
        participants: [{ ...lid, role: 'superadmin' }, customer],
      })
    );
    expect(await find()).toMatchObject([{ owned: false }]);
  });

  it('on OpenWA, whose list has only names, judges by the group itself', async () => {
    h.loadChannels.mockResolvedValue([shop]);
    const find = () => api().findCreatedGroups('shop', 'Case 1', since);
    h.findGroupsNamed.mockResolvedValue([
      g({ createdAt: null, createdBy: null, participants: [] }),
    ]);
    h.getGroup.mockResolvedValue(g());
    expect(await find()).toMatchObject([
      { owned: true, createdAt: new Date(1_800_000_010_000) },
    ]);
    // Everybody is listed by a hidden id: their numbers were asked for.
    expect(h.withPhones).toHaveBeenCalledWith(
      expect.objectContaining({ channel: shop, groupId: WA_GROUP })
    );
    h.getGroup.mockResolvedValue(g({ createdAt: 1_799_999_999 }));
    expect(await find()).toEqual([]);
    h.getGroup.mockResolvedValue(g({ createdBy: identity('971507777777') }));
    expect(await find()).toEqual([]);
  });

  it('throws when the list or the group could not be read', async () => {
    h.findGroupsNamed.mockRejectedValueOnce(new Error('not whole'));
    await expect(find()).rejects.toThrow('not whole');
    h.findGroupsNamed.mockResolvedValue([g()]);
    h.getGroup.mockRejectedValue(new WhapiError('down', 503));
    await expect(find()).rejects.toThrow('down');
  });

  it('gives the create call longer than a paced one', async () => {
    await api().createGroup('cfg-1', ['971501234567'], 'Case 1', 'k');
    expect(h.createGroup).toHaveBeenCalledWith(
      expect.objectContaining({ createTimeoutMs: 40_000 })
    );
  });
});

describe('getParticipants', () => {
  it('reads with a short timeout and lists hidden ids raw', async () => {
    expect(await api().getParticipants('cfg-1', WA_GROUP)).toEqual([
      '971500000000',
      '971501234567',
      '99999@lid',
    ]);
    expect(h.withPhones).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: WA_GROUP,
        timeoutMs: 8_000,
        deadline: expect.any(Number),
      })
    );
  });

  it('on OpenWA a missing group is gone, a missing session is not', async () => {
    h.loadChannels.mockResolvedValue([shop]);
    const missing = (what: string) =>
      h.getGroup.mockRejectedValueOnce(new OpenWAError(what, 404));
    missing(`Group ${WA_GROUP} not found`);
    expect(await api().getParticipants('shop', WA_GROUP)).toBeNull();
    missing("Session with id 'x' not found");
    await expect(api().getParticipants('shop', WA_GROUP)).rejects.toThrow(
      'Session'
    );
  });

  it('makes no gateway call on a disconnected number', async () => {
    h.loadChannels.mockResolvedValue([{ ...whapi, status: 'disconnected' }]);
    expect(await api().getParticipants('cfg-1', WA_GROUP)).toBeNull();
    expect(h.getGroup).not.toHaveBeenCalled();
  });

  it('answers null for a gone group and throws any other failure', async () => {
    h.getGroup.mockRejectedValueOnce(new WhapiError('gone', 404));
    const gone = vi
      .spyOn(WhapiError.prototype, 'isGroupNotFound', 'get')
      .mockReturnValueOnce(true);
    expect(await api().getParticipants('cfg-1', WA_GROUP)).toBeNull();
    gone.mockRestore();
    h.getGroup.mockRejectedValueOnce(new Error('timed out'));
    await expect(api().getParticipants('cfg-1', WA_GROUP)).rejects.toThrow(
      'timed out'
    );
  });
});

describe('getInviteLink', () => {
  it('asks the gateway on the account channel and answers the link', async () => {
    await expect(api().getInviteLink('cfg-1', WA_GROUP)).resolves.toBe(
      'https://chat.whatsapp.com/ABC'
    );
    expect(h.getInviteLink).toHaveBeenCalledWith({
      channel: whapi,
      groupId: WA_GROUP,
    });
  });

  it("refuses another account's number", async () => {
    await expect(
      api().getInviteLink('cfg-other', WA_GROUP)
    ).rejects.toBeInstanceOf(SubmissionGroupChannelError);
    expect(h.getInviteLink).not.toHaveBeenCalled();
  });
});

describe('createGroup', () => {
  it('creates on the account channel, reports who is missing, and fetches the link', async () => {
    const out = await api().createGroup(
      'cfg-1',
      ['971501234567', '971550000002', 'bogus'],
      'Submission S-1',
      'sg-1'
    );
    expect(h.loadChannels).toHaveBeenCalledWith(admin, 'acc-1');
    expect(h.createGroup).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: whapi,
        name: 'Submission S-1',
        participants: ['971501234567', '971550000002', 'bogus'],
        deadline: expect.any(Number),
      })
    );
    expect(out).toEqual({
      waGroupId: WA_GROUP,
      inviteLink: 'https://chat.whatsapp.com/ABC',
      refused: ['971550000002', 'bogus'],
    });
  });

  it('keeps the group when the invite link fails', async () => {
    h.getInviteLink.mockRejectedValue(new WhapiError('no', 403));
    const out = await api().createGroup('cfg-1', ['971501234567'], 'S', 'k');
    expect(out.inviteLink).toBeNull();
    expect(out.waGroupId).toBe(WA_GROUP);
  });

  it('throws when no group was created', async () => {
    h.createGroup.mockResolvedValue({
      group: { id: '' },
      added: [],
      refused: [],
      notAttempted: [],
      invalid: [],
      error: null,
    });
    await expect(
      api().createGroup('cfg-1', ['971501234567'], 'S', 'k')
    ).rejects.toThrow('no group');
  });

  it("refuses another account's, an official and a personal number", async () => {
    const own = { ...shop, id: 'own', isPersonal: true };
    h.loadChannels.mockResolvedValue([
      whapi,
      own,
      { ...whapi, id: 'cfg-meta', provider: 'meta' },
    ]);
    const create = (id: string) =>
      api().createGroup(id, ['971501234567'], 'S', 'k');
    await expect(create('cfg-other')).rejects.toBeInstanceOf(
      SubmissionGroupChannelError
    );
    for (const id of ['cfg-meta', 'own'])
      await expect(create(id)).rejects.toMatchObject({
        name: 'SubmissionGroupNotAttemptedError',
        cause: expect.any(GroupsUnsupportedError),
      });
    expect(h.createGroup).not.toHaveBeenCalled();
  });

  it('creates on a company phone of either gateway (476)', async () => {
    h.loadChannels.mockResolvedValue([whapi, shop]);
    const out = await api().createGroup('shop', ['971501234567'], 'S', 'k');
    expect(out.waGroupId).toBe(WA_GROUP);
    expect(h.createGroup.mock.calls[0][0]).toMatchObject({
      channel: shop,
      createTimeoutMs: 40_000,
    });
  });

  describe('a create that failed', () => {
    const failure = async (err: unknown) => {
      h.createGroup.mockRejectedValueOnce(err);
      return api()
        .createGroup('cfg-1', ['971501234567'], 'S', 'k')
        .catch((e: unknown) => e);
    };
    /** As the client reports a call without an answer. */
    const noAnswer = (code: string) =>
      Object.assign(new OpenWAError('OpenWA gateway is unreachable', 503), {
        cause: Object.assign(new Error('x'), { code, syscall: 'connect' }),
      });

    it.each([
      [
        'WhatsApp Web has no way to make one',
        new GroupCreateUnsupportedError('x'),
        true,
      ],
      ['WhatsApp refuses it, Whapi', new WhapiError('forbidden', 403), true],
      ['WhatsApp limits it, Whapi', new WhapiError('too many', 429), true],
      ['WhatsApp refuses it, OpenWA', new OpenWAError('forbidden', 403), true],
      ['WhatsApp limits it, OpenWA', new OpenWAError('rate limit', 503), true],
      ['the token is wrong', new WhapiError('unauthorized', 401), false],
      ['the token is unknown', new WhapiError('Service not found', 404), false],
      ['Whapi is not paid', new WhapiError('payment required', 402), false],
      ['the session is unknown', new OpenWAError('not found', 404), false],
      ['the page is not ready', new OpenWAError('busy', 409), false],
      [
        'the gateway takes no more calls',
        new OpenWAError('ThrottlerException: Too Many Requests', 429),
        false,
      ],
      ['nothing listens there', noAnswer('ECONNREFUSED'), false],
    ])('is the number’s own when %s', async (_, err, asked) => {
      const e = await failure(err);
      expect(e).toBeInstanceOf(SubmissionGroupNumberUnableError);
      expect(e).toMatchObject({ asked, cause: err, message: err.message });
    });

    it.each([
      new OpenWAError('Session is not connected (status: qr)', 409),
      new OpenWAError("Session 'x' is not active", 400),
    ])('says that the phone is not linked: %s', async (err) => {
      expect(await failure(err)).toMatchObject({
        name: 'SubmissionGroupNumberUnableError',
        message: NUMBER_DOWN_TEXT,
        asked: false,
      });
    });

    it.each([
      ['this group is refused, Whapi', new WhapiError('bad participant', 400)],
      ['this group is refused, OpenWA', new OpenWAError('bad id', 400)],
      ['Whapi failed', new WhapiError('gateway', 502)],
      ['the gateway failed', new OpenWAError('Internal server error', 500)],
      ['the answer was lost', noAnswer('ECONNRESET')],
      ['it took too long', new Error('timed out')],
    ])(
      'stays as it is, the group may exist or be at fault: %s',
      async (_, err) => {
        expect(await failure(err)).toBe(err);
      }
    );
  });
});

describe('sendInvite', () => {
  it('sends the link from the hosting number', async () => {
    await api().sendInvite('cfg-1', 'CODE1', '971501234567');
    expect(h.sendInviteLink).toHaveBeenCalledWith({
      channel: expect.objectContaining({ id: 'cfg-1' }),
      inviteCode: 'CODE1',
      to: '971501234567',
    });
  });

  it("refuses a number that isn't this account's", async () => {
    await expect(
      api().sendInvite('cfg-other', 'CODE1', '971501234567')
    ).rejects.toBeInstanceOf(SubmissionGroupChannelError);
    expect(h.sendInviteLink).not.toHaveBeenCalled();
  });
});

describe('sendGroupText', () => {
  it('returns the gateway message id', async () => {
    h.sendGroupText.mockResolvedValue({ messageId: 'wamid-1' });
    await expect(api().sendGroupText('cfg-1', WA_GROUP, 'hi')).resolves.toEqual(
      { waMessageId: 'wamid-1' }
    );
    expect(h.sendGroupText).toHaveBeenCalledWith({
      channel: whapi,
      groupId: WA_GROUP,
      text: 'hi',
    });
  });

  it('a number that cannot be read is NotAttempted; a removed one is ChannelError', async () => {
    h.sendGroupText.mockClear();
    h.loadChannels.mockRejectedValueOnce(new Error('read failed'));
    await expect(
      api().sendGroupText('cfg-1', WA_GROUP, 'hi')
    ).rejects.toBeInstanceOf(SubmissionGroupNotAttemptedError);
    await expect(
      api().sendGroupText('cfg-gone', WA_GROUP, 'hi')
    ).rejects.toBeInstanceOf(SubmissionGroupChannelError);
    expect(h.sendGroupText).not.toHaveBeenCalled();
  });
});

describe("a staff member's own number", () => {
  const own = { ...shop, id: 'own', isPersonal: true };
  beforeEach(() => h.loadChannels.mockResolvedValue([whapi, own, shop]));

  it('carries their text and attachments', async () => {
    h.sendGroupText.mockResolvedValue({ messageId: 'm1' });
    h.sendGroupMedia.mockResolvedValue({ messageId: 'm2' });
    expect(await api().sendGroupText('own', WA_GROUP, 'hi')).toEqual({
      waMessageId: 'm1',
    });
    const media = { kind: 'image' as const, link: 'https://x.test/a.png' };
    expect(await api().sendGroupMedia('own', WA_GROUP, media)).toEqual({
      waMessageId: 'm2',
    });
    expect(h.sendGroupText.mock.calls[0][0].channel).toBe(own);
    expect(h.sendGroupMedia.mock.calls[0][0].channel).toBe(own);
  });

  it('does nothing else in the group', async () => {
    await expect(api().getInviteLink('own', WA_GROUP)).rejects.toThrow();
    await expect(
      api().sendInvite('own', 'CODE', '971501234567')
    ).rejects.toThrow();
    await expect(api().closeGroup('own', WA_GROUP)).rejects.toThrow();
    expect(h.getInviteLink).not.toHaveBeenCalled();
    expect(h.sendInviteLink).not.toHaveBeenCalled();
    expect(h.getGroup).not.toHaveBeenCalled();
  });
});

describe('closeGroup', () => {
  it('removes everyone but our number, then leaves', async () => {
    await api().closeGroup('cfg-1', WA_GROUP);
    // Every call is bounded: a hanging number must not eat the cron's run.
    expect(h.getGroup).toHaveBeenCalledWith({
      channel: whapi,
      groupId: WA_GROUP,
      timeoutMs: 8_000,
    });
    expect(h.removeParticipants).toHaveBeenCalledWith({
      channel: whapi,
      groupId: WA_GROUP,
      participants: ['971501234567'],
      timeoutMs: 15_000,
      includeHidden: true,
    });
    expect(h.leaveGroup).toHaveBeenCalledWith({
      channel: whapi,
      groupId: WA_GROUP,
      timeoutMs: 15_000,
    });
    expect(h.removeParticipants.mock.invocationCallOrder[0]).toBeLessThan(
      h.leaveGroup.mock.invocationCallOrder[0]
    );
  });

  it('never removes the creator (our number) even when wabaId is not on file', async () => {
    h.loadChannels.mockResolvedValue([{ ...whapi, wabaId: null }]);
    await api().closeGroup('cfg-1', WA_GROUP);
    expect(h.removeParticipants).toHaveBeenCalledWith({
      channel: { ...whapi, wabaId: null },
      groupId: WA_GROUP,
      participants: ['971501234567'],
      timeoutMs: 15_000,
      includeHidden: true,
    });
  });

  it('asks a disconnected number nothing: its 404 would read as closed', async () => {
    h.loadChannels.mockResolvedValue([{ ...whapi, status: 'disconnected' }]);
    h.getGroup.mockRejectedValue(new WhapiError('Service not found', 404));
    await expect(api().closeGroup('cfg-1', WA_GROUP)).rejects.toThrow(
      SubmissionGroupNumberDisconnectedError
    );
    expect(h.getGroup).not.toHaveBeenCalled();
  });

  it('counts a group already gone as closed', async () => {
    h.getGroup.mockRejectedValue(new WhapiError('not found', 404));
    await expect(api().closeGroup('cfg-1', WA_GROUP)).resolves.toBeUndefined();
    expect(h.leaveGroup).not.toHaveBeenCalled();

    h.getGroup.mockResolvedValue({ id: WA_GROUP, participants: [] });
    h.leaveGroup.mockRejectedValue(new WhapiError('not found', 404));
    await expect(api().closeGroup('cfg-1', WA_GROUP)).resolves.toBeUndefined();
  });

  it('on OpenWA takes out everybody but the creator, all behind hidden ids', async () => {
    h.loadChannels.mockResolvedValue([shop]);
    h.getGroup.mockResolvedValue({
      id: WA_GROUP,
      participants: [
        { jid: '11111@lid', waId: '11111@lid', role: 'superadmin' },
        { jid: '99999@lid', waId: '99999@lid', role: 'member' },
      ],
    });
    // The gateway cannot say which of them is our number.
    h.contactLid.mockResolvedValue(null);
    await api().closeGroup('shop', WA_GROUP);
    expect(
      h.removeParticipants.mock.calls.map(([a]) => a.participants)
    ).toEqual([['99999@lid']]);
    expect(h.leaveGroup).toHaveBeenCalledOnce();
  });

  it('on OpenWA, which keeps the chat of a group we left, that one is closed', async () => {
    h.loadChannels.mockResolvedValue([shop]);
    h.getGroup.mockResolvedValue({
      id: WA_GROUP,
      participants: [{ ...identity('971501234567'), role: 'member' }],
    });
    await api().closeGroup('shop', WA_GROUP);
    expect(h.removeParticipants).not.toHaveBeenCalled();
    expect(h.leaveGroup).not.toHaveBeenCalled();
  });

  it('removes the hidden members too, in a call of their own, before leaving', async () => {
    await api().closeGroup('cfg-1', WA_GROUP);
    expect(
      h.removeParticipants.mock.calls.map(([a]) => a.participants)
    ).toEqual([['971501234567'], ['99999@lid']]);
    expect(h.removeParticipants.mock.invocationCallOrder[1]).toBeLessThan(
      h.leaveGroup.mock.invocationCallOrder[0]
    );
  });

  it('stays, and says how many, when WhatsApp keeps someone in', async () => {
    h.removeParticipants.mockResolvedValueOnce({
      processed: [],
      failed: [identity('971501234567')],
    });
    const err = await api()
      .closeGroup('cfg-1', WA_GROUP)
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(SubmissionGroupCloseIncompleteError);
    expect((err as Error).message).toBe(closeRemainingText(1));
    expect(h.leaveGroup).not.toHaveBeenCalled();
  });

  it('a refused hidden id counts as still in; a number that is down does not', async () => {
    h.removeParticipants
      .mockResolvedValueOnce({ processed: [], failed: [] })
      .mockRejectedValueOnce(new WhapiError('bad participant', 400));
    await expect(api().closeGroup('cfg-1', WA_GROUP)).rejects.toThrow(
      closeRemainingText(1)
    );
    h.removeParticipants
      .mockResolvedValueOnce({ processed: [], failed: [] })
      .mockRejectedValueOnce(new WhapiError('down', 502));
    await expect(api().closeGroup('cfg-1', WA_GROUP)).rejects.toThrow('down');
    expect(h.leaveGroup).not.toHaveBeenCalled();
  });

  it('never removes a hidden id that may be our own number', async () => {
    h.getGroup.mockResolvedValue({
      id: WA_GROUP,
      participants: [
        { jid: '11111@lid', waId: null, role: 'admin' },
        { jid: '99999@lid', waId: null, role: 'member' },
      ],
    });
    await expect(api().closeGroup('cfg-1', WA_GROUP)).rejects.toThrow(
      closeRemainingText(1)
    );
    expect(h.removeParticipants).not.toHaveBeenCalled();
    expect(h.leaveGroup).not.toHaveBeenCalled();
  });

  it('leaves anyway once the caller has given up on them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.getGroup.mockResolvedValue({
      id: WA_GROUP,
      participants: [
        { jid: '11111@lid', waId: null, role: 'admin' },
        { jid: '99999@lid', waId: null, role: 'member' },
      ],
    });
    await api().closeGroup('cfg-1', WA_GROUP, { leaveAnyway: true });
    expect(h.leaveGroup).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[submission-groups] left a group with 1 still in it'
    );
  });

  it('propagates any other failure', async () => {
    h.removeParticipants.mockRejectedValue(new WhapiError('not admin', 403));
    await expect(api().closeGroup('cfg-1', WA_GROUP)).rejects.toThrow(
      'not admin'
    );
    expect(h.leaveGroup).not.toHaveBeenCalled();
  });
});

describe('addParticipant (211)', () => {
  const outcome = (o: Record<string, unknown>) => ({
    added: [],
    refused: [],
    notAttempted: [],
    invalid: [],
    error: null,
    ...o,
  });

  it('adds one number on the group', async () => {
    h.addParticipants.mockResolvedValue(
      outcome({ added: [identity('971501234567')] })
    );
    expect(await api().addParticipant('cfg-1', WA_GROUP, '971501234567')).toBe(
      'added'
    );
    expect(h.addParticipants).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: WA_GROUP,
        participants: ['971501234567'],
      })
    );
  });

  it('answers refused when WhatsApp declines or the number is invalid', async () => {
    h.addParticipants.mockResolvedValue(
      outcome({ refused: [identity('971501234567')] })
    );
    expect(await api().addParticipant('cfg-1', WA_GROUP, '971501234567')).toBe(
      'refused'
    );
    h.addParticipants.mockResolvedValue(outcome({ invalid: ['12'] }));
    expect(await api().addParticipant('cfg-1', WA_GROUP, '12')).toBe('refused');
  });

  it('throws when the call itself failed', async () => {
    h.addParticipants.mockResolvedValue(
      outcome({ notAttempted: ['971501234567'], error: 'unavailable' })
    );
    await expect(
      api().addParticipant('cfg-1', WA_GROUP, '971501234567')
    ).rejects.toThrow('unavailable');
  });

  it('tells an add that may have happened from one that did not', async () => {
    const thrownFor = async (error: string | null) => {
      h.addParticipants.mockResolvedValue(
        outcome({ notAttempted: ['971501234567'], error })
      );
      return api()
        .addParticipant('cfg-1', WA_GROUP, '971501234567')
        .catch((err: unknown) => err);
    };
    for (const error of ['not_admin', 'rate_limited', 'time_budget', null]) {
      expect(await thrownFor(error)).toBeInstanceOf(
        SubmissionGroupNotAttemptedError
      );
    }
    for (const error of ['gateway_unavailable', 'unknown']) {
      expect(await thrownFor(error)).not.toBeInstanceOf(
        SubmissionGroupNotAttemptedError
      );
    }
    h.loadChannels.mockRejectedValueOnce(new Error('db down'));
    expect(
      await api()
        .addParticipant('cfg-1', WA_GROUP, '971501234567')
        .catch((err: unknown) => err)
    ).toBeInstanceOf(SubmissionGroupNotAttemptedError);
  });

  it('throws when the number was never tried, with no error named', async () => {
    h.addParticipants.mockResolvedValue(
      outcome({ notAttempted: ['971501234567'] })
    );
    await expect(
      api().addParticipant('cfg-1', WA_GROUP, '971501234567')
    ).rejects.toThrow('not attempted');
  });

  it('refuses a number that is not Whapi', async () => {
    await expect(
      api().addParticipant('cfg-meta', WA_GROUP, '971501234567')
    ).rejects.toThrow();
    expect(h.addParticipants).not.toHaveBeenCalled();
  });
});

describe('removeParticipant', () => {
  it('refuses our own number without calling the gateway', async () => {
    await expect(
      api().removeParticipant('cfg-1', WA_GROUP, '971500000000')
    ).rejects.toThrow('our own number');
    expect(h.removeParticipants).not.toHaveBeenCalled();
  });

  it('removes one number through the gateway', async () => {
    h.removeParticipants.mockResolvedValue({ failed: [] });
    await expect(
      api().removeParticipant('cfg-1', WA_GROUP, '971501234567')
    ).resolves.toBeUndefined();
    expect(h.removeParticipants).toHaveBeenCalledWith({
      channel: whapi,
      groupId: WA_GROUP,
      participants: ['971501234567'],
    });
  });

  it('throws when the gateway reports the number as failed', async () => {
    h.removeParticipants.mockResolvedValue({ failed: ['971501234567'] });
    await expect(
      api().removeParticipant('cfg-1', WA_GROUP, '971501234567')
    ).rejects.toThrow('remove participant failed');
  });
});
