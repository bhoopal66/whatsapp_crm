import { describe, expect, it, vi } from 'vitest';

import type { GroupInboundMessage } from '@/lib/groups/inbound';

import {
  MEDIA_COPY_TIMEOUT_MS,
  recordSubmissionGroupInbound,
  senderKindOf,
  settleOwnNumberEcho,
  type CopyMedia,
  type InboundStore,
} from './inbound';
import type { SubmissionGroup, UnsettledSend } from './store';

const WA_GROUP = '120363000000000001@g.us';
const channel = { id: 'cfg-1', accountId: 'acc-1' };

const group = {
  id: 'sg-1',
  contactId: 'contact-1',
  coordinatorPhone: '+971 55 000 0002',
} as SubmissionGroup;

function msg(over: Partial<GroupInboundMessage> = {}): GroupInboundMessage {
  return {
    id: 'm-1',
    waGroupId: WA_GROUP,
    fromMe: false,
    senderWaId: '971501234567',
    senderName: 'Ada',
    type: 'text',
    body: 'hello',
    media: null,
    sentAt: '2026-10-16T10:00:00.000Z',
    ...over,
  };
}

function fakeStore(over: Partial<InboundStore> = {}) {
  return {
    findByWaGroupId: vi.fn(async (_a: string, _c: string, wa: string) =>
      wa === WA_GROUP ? group : null
    ),
    contactConsent: vi.fn(async () => ({
      allowed: true,
      phone: '+971 050 123 4567',
    })),
    recordInbound: vi.fn(async () => true),
    reconcileEcho: vi.fn(async () => true),
    inboundMessageId: vi.fn(async (): Promise<number | null> => 9001),
    hasCopyOf: vi.fn(async () => false),
    unsettledSends: vi.fn(async (): Promise<UnsettledSend[]> => []),
    ...over,
  } satisfies InboundStore;
}

/** Whapi's id for a message, as it reads the copy (message-key.ts). */
const COPY = 'PrD77_8AESIzRP8-gAbCdEf';

describe('settleOwnNumberEcho', () => {
  const ID = `true_${WA_GROUP}_3EB0FBEFFF0011223344FF_99990000@lid`;
  const send = (over: Partial<UnsettledSend> = {}): UnsettledSend => ({
    id: '7',
    senderUserId: 'kay',
    type: 'text',
    text: 'hello',
    createdAt: new Date('2026-10-16T09:59:58.500Z'),
    ...over,
  });
  const settle = async (
    sends: UnsettledSend[],
    over: Partial<GroupInboundMessage> = {},
    known = false
  ) => {
    const store = {
      findByWaGroup: vi.fn(async (_a: string, wa: string) =>
        wa === WA_GROUP ? group : null
      ),
      hasCopyOf: vi.fn(async () => known),
      unsettledSends: vi.fn(async () => sends),
      settleSend: vi.fn(async () => true),
    };
    const settled = await settleOwnNumberEcho(
      store,
      { accountId: 'acc-1', userId: 'kay' },
      msg({ id: ID, fromMe: true, ...over })
    );
    return { store, settled };
  };

  it("gives the person's oldest pending send its id", async () => {
    const { store, settled } = await settle([
      send({ id: '6', senderUserId: 'ali' }),
      send({ id: '7' }),
      send({ id: '8' }),
    ]);
    expect(settled).toBe(true);
    expect(store.findByWaGroup).toHaveBeenCalledWith('acc-1', WA_GROUP);
    expect(store.settleSend).toHaveBeenCalledExactlyOnceWith('7', 'sent', ID);
  });

  it('knows an attachment without a caption by its kind', async () => {
    const { store } = await settle(
      [
        send({ id: '6', type: 'document', text: '' }),
        send({ type: 'image', text: '' }),
      ],
      { type: 'image', body: null }
    );
    expect(store.settleSend).toHaveBeenCalledExactlyOnceWith('7', 'sent', ID);
  });

  it('never moves an id from the send that has it', async () => {
    // Two photos: the first is answered, the second still on its way.
    const { store, settled } = await settle(
      [send({ id: '8', type: 'image', text: '' })],
      { type: 'image', body: null },
      true
    );
    expect(settled).toBe(false);
    expect(store.hasCopyOf).toHaveBeenCalledWith('sg-1', ID, 'out');
    expect(store.settleSend).not.toHaveBeenCalled();
  });

  it('is not of a send written after it', async () => {
    const written = async (iso: string, sentAt = '2026-10-16T10:00:00.000Z') =>
      (await settle([send({ createdAt: new Date(iso) })], { sentAt })).settled;
    // WhatsApp's time is in whole seconds.
    expect(await written('2026-10-16T10:00:00.900Z')).toBe(true);
    expect(await written('2026-10-16T10:00:01.000Z')).toBe(false);
    expect(await written('2026-10-16T10:00:01.000Z', 'not a date')).toBe(true);
  });

  it("leaves alone what is not this person's send", async () => {
    for (const [sends, over] of [
      [[], {}],
      [[send({ senderUserId: 'ali' })], {}],
      [[send({ text: 'hello there' })], {}],
      [[send()], { fromMe: false }],
      [[send()], { waGroupId: '120363000000000009@g.us' }],
    ] as [UnsettledSend[], Partial<GroupInboundMessage>][]) {
      const { store, settled } = await settle(sends, over);
      expect(settled).toBe(false);
      expect(store.settleSend).not.toHaveBeenCalled();
    }
  });
});

describe('senderKindOf', () => {
  it('matches the customer across trunk-0 and formatting differences', () => {
    expect(senderKindOf('971501234567', '+971 050 123 4567', null)).toBe(
      'customer'
    );
  });
  it('matches the coordinator phone', () => {
    expect(senderKindOf('971550000002', '971501234567', '00971550000002')).toBe(
      'coordinator'
    );
  });
  it("matches any of the bank's coordinator numbers (142)", () => {
    expect(
      senderKindOf('971550000003', '971501234567', null, [
        '971550000004',
        '9710550000003',
      ])
    ).toBe('coordinator');
  });
  it("records a bank coordinator's message as the coordinator (142)", async () => {
    const recordInbound = vi.fn<InboundStore['recordInbound']>(
      async () => true
    );
    const store = fakeStore({
      findByWaGroupId: vi.fn(async () => ({
        ...group,
        coordinatorPhones: ['971550000003'],
      })),
      recordInbound,
    });
    await recordSubmissionGroupInbound(store, channel, [
      msg({ senderWaId: '971550000003' }),
    ]);
    expect(recordInbound.mock.calls[0][0].senderKind).toBe('coordinator');
  });
  it('is other for anyone else or a hidden number', () => {
    expect(senderKindOf('971509999999', '971501234567', null)).toBe('other');
    expect(senderKindOf('123456789@lid', '971501234567', null)).toBe('other');
    expect(senderKindOf(null, '971501234567', null)).toBe('other');
  });
});

describe('recordSubmissionGroupInbound', () => {
  it('records a submission-group message scoped to the account and number', async () => {
    const store = fakeStore();
    const out = await recordSubmissionGroupInbound(store, channel, [msg()]);
    expect(out).toEqual({
      recorded: 1,
      reconciled: 0,
      duplicates: 0,
      failed: 0,
    });
    expect(store.findByWaGroupId).toHaveBeenCalledWith(
      'acc-1',
      'cfg-1',
      WA_GROUP
    );
    expect(store.recordInbound).toHaveBeenCalledWith({
      groupId: 'sg-1',
      waMessageId: 'm-1',
      senderWaId: '971501234567',
      senderKind: 'customer',
      type: 'text',
      body: 'hello',
      media: null,
      waTimestamp: new Date('2026-10-16T10:00:00.000Z'),
    });
  });

  it("skips the hosting number's copy of what staff sent from their own number", async () => {
    const store = fakeStore({
      hasCopyOf: vi.fn(async (_g: string, id: string) => id === COPY),
    });
    const copyMedia = vi.fn(async () => null);
    const out = await recordSubmissionGroupInbound(
      store,
      channel,
      [
        msg({ id: COPY, type: 'image', media: { link: 'https://x.test/a' } }),
        msg({ id: 'm-2' }),
      ],
      { copyMedia }
    );
    expect(out).toMatchObject({ recorded: 1, duplicates: 1, failed: 0 });
    expect(store.hasCopyOf).toHaveBeenCalledWith('sg-1', COPY);
    expect(store.recordInbound).toHaveBeenCalledTimes(1);
    expect(copyMedia).not.toHaveBeenCalled();
  });

  describe('a copy that comes before the send has its id', () => {
    const open = (over: Partial<UnsettledSend> = {}): UnsettledSend => ({
      id: '7',
      senderUserId: 'kay',
      type: 'text',
      text: 'hello',
      createdAt: new Date(),
      ...over,
    });
    /** The send gets its id during the nth wait; 0: never. */
    const arrive = async (
      sends: UnsettledSend[],
      nth: number,
      over: Partial<GroupInboundMessage> = {}
    ) => {
      let settled = false;
      const store = fakeStore({
        hasCopyOf: vi.fn(async () => settled),
        unsettledSends: vi.fn(async () => sends),
      });
      const waits: number[] = [];
      const out = await recordSubmissionGroupInbound(
        store,
        channel,
        [msg({ id: COPY, ...over })],
        {
          wait: async (ms) => {
            waits.push(ms);
            settled = waits.length === nth;
          },
        }
      );
      expect(store.reconcileEcho).not.toHaveBeenCalled();
      return { recorded: out.recorded, duplicates: out.duplicates, waits };
    };

    it('waits for it, also for an attachment without a caption', async () => {
      const second = { recorded: 0, duplicates: 1, waits: [1_000, 2_000] };
      expect(await arrive([open()], 2)).toEqual(second);
      expect(
        await arrive([open({ type: 'document', text: '' })], 2, {
          type: 'document',
          body: null,
        })
      ).toEqual(second);
    });

    it('is recorded in the end when no send turns out to be it', async () => {
      // The customer may well write the same words.
      expect(await arrive([open()], 0)).toEqual({
        recorded: 1,
        duplicates: 0,
        waits: [1_000, 2_000, 4_000],
      });
    });

    it('waits for nothing else', async () => {
      const at_once = { recorded: 1, duplicates: 0, waits: [] };
      expect(await arrive([], 1)).toEqual(at_once);
      expect(await arrive([open({ text: 'Kay (Agent): hello' })], 1)).toEqual(
        at_once
      );
      expect(await arrive([open({ type: 'image' })], 1)).toEqual(at_once);
      // A send left without an answer minutes ago: nothing is on its way.
      const old = new Date(Date.now() - 3 * 60_000);
      expect(await arrive([open({ createdAt: old })], 1)).toEqual(at_once);
      // An id with no key in it is never found, so it is not waited for.
      expect(await arrive([open()], 1, { id: 'm-1' })).toEqual(at_once);
    });
  });

  const echo = (over: Partial<GroupInboundMessage> = {}) =>
    msg({
      id: 'wa-echo',
      fromMe: true,
      senderWaId: '971500000001',
      body: 'Ali (Agent): hi',
      sentAt: '2026-10-16T10:19:58.000Z',
      ...over,
    });

  it('tells a hidden sender by the number behind the id, when it is known (476)', async () => {
    const store = fakeStore();
    const hidden = (id: string, senderWaId: string) => msg({ id, senderWaId });
    const phones: Record<string, string> = {
      '10001@lid': '971501234567',
      '10002@lid': '971550000002',
    };
    const phoneOf = vi.fn(async (id: string) => phones[id] ?? null);
    await recordSubmissionGroupInbound(
      store,
      channel,
      [
        hidden('m-1', '10001@lid'),
        hidden('m-2', '10002@lid'),
        hidden('m-3', '10003@lid'),
        hidden('m-4', '971501234567'),
        // Not a submission group: nothing is asked.
        { ...hidden('m-5', '10004@lid'), waGroupId: 'other@g.us' },
      ],
      { phoneOf }
    );
    expect(
      vi
        .mocked(store.recordInbound)
        .mock.calls.map(([m]) => [m.senderWaId, m.senderKind])
    ).toEqual([
      ['971501234567', 'customer'],
      ['971550000002', 'coordinator'],
      ['10003@lid', 'other'],
      ['971501234567', 'customer'],
    ]);
    expect(phoneOf.mock.calls.map(([id]) => id)).toEqual([
      '10001@lid',
      '10002@lid',
      '10003@lid',
    ]);
  });

  it('an echo of our own send is given to the matching row and never stored', async () => {
    const store = fakeStore();
    const out = await recordSubmissionGroupInbound(store, channel, [echo()]);
    expect(store.reconcileEcho).toHaveBeenCalledExactlyOnceWith({
      groupId: 'sg-1',
      waMessageId: 'wa-echo',
      type: 'text',
      text: 'Ali (Agent): hi',
      sentAt: new Date('2026-10-16T10:19:58.000Z'),
    });
    expect(store.recordInbound).not.toHaveBeenCalled();
    expect(out).toEqual({
      recorded: 0,
      reconciled: 1,
      duplicates: 0,
      failed: 0,
    });
  });

  it("an attachment's echo is matched by its caption", async () => {
    const store = fakeStore();
    const out = await recordSubmissionGroupInbound(store, channel, [
      echo({ type: 'image', body: 'Ali (Agent)', media: { id: 'x' } }),
    ]);
    expect(store.reconcileEcho).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'image', text: 'Ali (Agent)' })
    );
    expect(store.recordInbound).not.toHaveBeenCalled();
    expect(out.reconciled).toBe(1);
  });

  it('an echo that matches no row is ignored and never stored', async () => {
    const store = fakeStore({ reconcileEcho: vi.fn(async () => false) });
    const out = await recordSubmissionGroupInbound(store, channel, [echo()]);
    expect(store.recordInbound).not.toHaveBeenCalled();
    expect(out.reconciled).toBe(0);
  });

  it('an echo without a usable timestamp is matched with no upper bound', async () => {
    const store = fakeStore();
    await recordSubmissionGroupInbound(store, channel, [
      echo({ sentAt: 'not a date' }),
    ]);
    expect(store.reconcileEcho).toHaveBeenCalledWith(
      expect.objectContaining({ sentAt: null })
    );
  });

  it('an empty echo, or one outside a submission group, is ignored', async () => {
    const store = fakeStore();
    await recordSubmissionGroupInbound(store, channel, [
      echo({ body: null }),
      echo({ type: 'image', body: null, media: { id: 'x' } }),
      echo({ waGroupId: '120363000000000999@g.us' }),
    ]);
    expect(store.reconcileEcho).not.toHaveBeenCalled();
    expect(store.recordInbound).not.toHaveBeenCalled();
  });

  it('ignores chats that are not submission groups', async () => {
    const store = fakeStore();
    await recordSubmissionGroupInbound(store, channel, [
      msg({ waGroupId: '120363000000000999@g.us' }),
    ]);
    expect(store.recordInbound).not.toHaveBeenCalled();
  });

  it('counts a duplicate and isolates a failing message', async () => {
    const recordInbound = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('P0002'))
      .mockResolvedValueOnce(true);
    const store = fakeStore({ recordInbound });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await recordSubmissionGroupInbound(store, channel, [
      msg({ id: 'a' }),
      msg({ id: 'b', senderWaId: '971550000002' }),
      msg({ id: 'c', senderWaId: '971509999999' }),
    ]);
    err.mockRestore();
    expect(out).toEqual({
      recorded: 1,
      reconciled: 0,
      duplicates: 1,
      failed: 1,
    });
    expect(recordInbound.mock.calls.map((c) => c[0].senderKind)).toEqual([
      'customer',
      'coordinator',
      'other',
    ]);
    // One lookup per group and per contact for the whole delivery.
    expect(store.findByWaGroupId).toHaveBeenCalledTimes(1);
    expect(store.contactConsent).toHaveBeenCalledTimes(1);
  });

  describe('case SLA hook', () => {
    const hook = (caseId: string | null = 'case-1') => ({
      caseIdForGroup: vi.fn(async () => caseId),
      customerMessage: vi.fn(async () => 'on_track'),
    });

    it("a new customer message is the case's customer_message", async () => {
      const caseSla = hook();
      await recordSubmissionGroupInbound(fakeStore(), channel, [msg()], {
        caseSla,
      });
      expect(caseSla.caseIdForGroup).toHaveBeenCalledWith('sg-1');
      expect(caseSla.customerMessage).toHaveBeenCalledWith('case-1');
    });

    it('a staff echo, a duplicate, a coordinator or another sender fires nothing', async () => {
      const caseSla = hook();
      await recordSubmissionGroupInbound(fakeStore(), channel, [echo()], {
        caseSla,
      });
      await recordSubmissionGroupInbound(
        fakeStore({ recordInbound: vi.fn(async () => false) }),
        channel,
        [msg()],
        { caseSla }
      );
      await recordSubmissionGroupInbound(
        fakeStore(),
        channel,
        [
          msg({ id: 'b', senderWaId: '971550000002' }),
          msg({ id: 'c', senderWaId: '971509999999' }),
        ],
        { caseSla }
      );
      expect(caseSla.customerMessage).not.toHaveBeenCalled();
    });

    it('a group without a case fires nothing', async () => {
      const caseSla = hook(null);
      await recordSubmissionGroupInbound(fakeStore(), channel, [msg()], {
        caseSla,
      });
      expect(caseSla.customerMessage).not.toHaveBeenCalled();
    });

    it('a failing SLA event is logged, never counted against the delivery', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const caseSla = hook();
      caseSla.customerMessage.mockRejectedValue(new Error('db down'));
      const out = await recordSubmissionGroupInbound(
        fakeStore(),
        channel,
        [msg()],
        { caseSla }
      );
      err.mockRestore();
      expect(out).toMatchObject({ recorded: 1, failed: 0 });
    });
  });

  describe('customer text hook (183)', () => {
    it('hands on a new customer text with its body', async () => {
      const customerText = vi.fn();
      await recordSubmissionGroupInbound(fakeStore(), channel, [msg()], {
        customerText,
      });
      expect(customerText).toHaveBeenCalledWith({
        accountId: 'acc-1',
        groupId: 'sg-1',
        waMessageId: 'm-1',
        body: 'hello',
      });
    });

    it('skips staff texts, duplicates, empty texts and media', async () => {
      const customerText = vi.fn();
      // The coordinator writes; then a redelivered customer text.
      await recordSubmissionGroupInbound(
        fakeStore(),
        channel,
        [
          msg({ id: 'c-1', senderWaId: '971550000002' }),
          msg({ id: 'e-1', body: '' }),
          msg({ id: 'd-1', type: 'image', body: '1', media: { id: 'x' } }),
        ],
        { customerText }
      );
      await recordSubmissionGroupInbound(
        fakeStore({ recordInbound: vi.fn(async () => false) }),
        channel,
        [msg()],
        { customerText }
      );
      expect(customerText).not.toHaveBeenCalled();
    });

    it('a throwing hook leaves the counts unchanged', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const customerText = vi.fn(() => {
        throw new Error('boom');
      });
      const out = await recordSubmissionGroupInbound(
        fakeStore(),
        channel,
        [msg(), msg({ id: 'm-2' })],
        { customerText }
      );
      err.mockRestore();
      expect(customerText).toHaveBeenCalledTimes(2);
      expect(out).toEqual({
        recorded: 2,
        reconciled: 0,
        duplicates: 0,
        failed: 0,
      });
    });
  });

  describe('customer document hook', () => {
    const pdf = {
      id: 'media-1',
      link: 'https://gate.whapi.cloud/media/media-1',
      mime_type: 'application/pdf',
      filename: 'salary.pdf',
      file_size: 1234,
    };
    const docMsg = (over: Partial<GroupInboundMessage> = {}) =>
      msg({ type: 'document', body: 'my salary', media: pdf, ...over });
    const slaHook = () => ({
      caseIdForGroup: vi.fn(async () => 'case-1'),
      customerMessage: vi.fn(async () => 'on_track'),
    });

    it("files a customer's document once with the new row's id", async () => {
      const store = fakeStore();
      const customerDocument = vi.fn(async () => 'TC-000001');
      const out = await recordSubmissionGroupInbound(
        store,
        channel,
        [docMsg()],
        { customerDocument }
      );
      expect(out).toMatchObject({ recorded: 1, duplicates: 0, failed: 0 });
      expect(store.inboundMessageId).toHaveBeenCalledWith('sg-1', 'm-1');
      expect(customerDocument).toHaveBeenCalledTimes(1);
      expect(customerDocument).toHaveBeenCalledWith({
        accountId: 'acc-1',
        contactId: 'contact-1',
        groupId: 'sg-1',
        groupMessageId: 9001,
        waMessageId: 'm-1',
        kind: 'document',
        media: pdf,
        caption: 'my salary',
        sentAt: '2026-10-16T10:00:00.000Z',
      });
    });

    it("files a customer's photo", async () => {
      const customerDocument = vi.fn(async () => 'TC-000001');
      const photo = {
        id: 'media-2',
        link: 'https://x/p.jpg',
        mime_type: 'image/jpeg',
      };
      await recordSubmissionGroupInbound(
        fakeStore(),
        channel,
        [msg({ type: 'image', body: null, media: photo })],
        { customerDocument }
      );
      expect(customerDocument).toHaveBeenCalledTimes(1);
      expect(customerDocument).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'image', media: photo, caption: null })
      );
    });

    it('files nothing for a sticker, an audio, staff, a duplicate or a group without a contact', async () => {
      const customerDocument = vi.fn(async () => 'TC-000001');
      await recordSubmissionGroupInbound(
        fakeStore(),
        channel,
        [
          docMsg({ id: 's', type: 'sticker' }),
          docMsg({ id: 'a', type: 'audio' }),
          docMsg({ id: 'n', media: null }),
          docMsg({ id: 'c', senderWaId: '971550000002' }),
          docMsg({ id: 'o', senderWaId: '971509999999' }),
        ],
        { customerDocument }
      );
      await recordSubmissionGroupInbound(
        fakeStore({ recordInbound: vi.fn(async () => false) }),
        channel,
        [docMsg()],
        { customerDocument }
      );
      await recordSubmissionGroupInbound(
        fakeStore({
          findByWaGroupId: vi.fn(async () => ({ ...group, contactId: null })),
        }),
        channel,
        [docMsg()],
        { customerDocument }
      );
      expect(customerDocument).not.toHaveBeenCalled();
    });

    it('a throwing or rejecting hook changes no count and no SLA call', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const throwing = vi.fn(() => {
        throw new Error('boom');
      });
      const rejecting = vi.fn(async () => {
        throw new Error('storage down');
      });
      const lookupFails = fakeStore({
        inboundMessageId: vi.fn(async () => {
          throw new Error('db down');
        }),
      });
      for (const [store, customerDocument] of [
        [fakeStore(), throwing],
        [fakeStore(), rejecting],
        [lookupFails, rejecting],
      ] as const) {
        const caseSla = slaHook();
        const out = await recordSubmissionGroupInbound(
          store,
          channel,
          [docMsg(), docMsg({ id: 'm-2' })],
          { caseSla, customerDocument }
        );
        expect(out).toEqual({
          recorded: 2,
          reconciled: 0,
          duplicates: 0,
          failed: 0,
        });
        expect(caseSla.customerMessage).toHaveBeenCalledTimes(2);
      }
      expect(throwing).toHaveBeenCalledTimes(2);
      expect(rejecting).toHaveBeenCalledTimes(2);
      err.mockRestore();
    });
  });

  describe('a file is copied into our bucket before the write', () => {
    const pdf = {
      id: 'media-1',
      link: 'https://s3.eu-central-1.wasabisys.com/in-files/doc.pdf',
      mime_type: 'application/pdf',
      filename: 'salary.pdf',
      file_size: 1234,
    };
    const ours = {
      ...pdf,
      link: 'https://crm.example/supabase/storage/v1/object/public/chat-media/account-acc-1/inbound/media-1.pdf',
    };
    const docMsg = (over: Partial<GroupInboundMessage> = {}) =>
      msg({ type: 'document', body: 'my salary', media: pdf, ...over });
    const recordedMedia = (store: ReturnType<typeof fakeStore>) =>
      vi.mocked(store.recordInbound).mock.calls.map(([input]) => input.media);

    it('records our link, and the document hook files it', async () => {
      const store = fakeStore();
      const copyMedia = vi.fn(async () => ours);
      const customerDocument = vi.fn();
      const out = await recordSubmissionGroupInbound(
        store,
        channel,
        [docMsg()],
        { copyMedia, customerDocument }
      );
      expect(out).toMatchObject({ recorded: 1, failed: 0 });
      expect(copyMedia).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'm-1', media: pdf })
      );
      expect(recordedMedia(store)).toEqual([ours]);
      expect(customerDocument).toHaveBeenCalledWith(
        expect.objectContaining({ media: ours })
      );
    });

    it('a file from the bank or anyone else is copied too', async () => {
      const store = fakeStore();
      await recordSubmissionGroupInbound(
        store,
        channel,
        [docMsg({ senderWaId: '971550000002', type: 'video' })],
        { copyMedia: async () => ours }
      );
      expect(recordedMedia(store)).toEqual([ours]);
    });

    it('no copy (opted out or failed) records the gateway link', async () => {
      const store = fakeStore();
      const customerDocument = vi.fn();
      await recordSubmissionGroupInbound(store, channel, [docMsg()], {
        copyMedia: async () => null,
        customerDocument,
      });
      expect(recordedMedia(store)).toEqual([pdf]);
      expect(customerDocument).toHaveBeenCalledWith(
        expect.objectContaining({ media: pdf })
      );
    });

    it('a throwing or rejecting copy still records the message', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const store = fakeStore();
      const out = await recordSubmissionGroupInbound(
        store,
        channel,
        [docMsg(), docMsg({ id: 'm-2' })],
        {
          copyMedia: vi
            .fn<CopyMedia>()
            .mockImplementationOnce(() => {
              throw new Error('boom');
            })
            .mockRejectedValueOnce(new Error('storage down')),
        }
      );
      expect(out).toMatchObject({ recorded: 2, failed: 0 });
      expect(recordedMedia(store)).toEqual([pdf, pdf]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('wasabisys');
      warn.mockRestore();
    });

    it('a copy that hangs past the budget records the gateway link', async () => {
      vi.useFakeTimers();
      try {
        const store = fakeStore();
        const done = recordSubmissionGroupInbound(store, channel, [docMsg()], {
          copyMedia: () => new Promise(() => {}),
        });
        await vi.advanceTimersByTimeAsync(MEDIA_COPY_TIMEOUT_MS);
        expect(await done).toMatchObject({ recorded: 1, failed: 0 });
        expect(recordedMedia(store)).toEqual([pdf]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("adds nothing when a staff phone's report of it is recorded meanwhile", async () => {
      const page = new Set<string>();
      const store = fakeStore({
        hasCopyOf: vi.fn(async () => page.size > 0),
      });
      const hooks = {
        customerDocument: vi.fn(),
        caseSla: { caseIdForGroup: vi.fn(), customerMessage: vi.fn() },
      };
      const out = await recordSubmissionGroupInbound(
        store,
        channel,
        [docMsg({ id: COPY })],
        {
          copyMedia: async () => {
            page.add('the same message');
            return ours;
          },
          ...hooks,
        }
      );
      expect(out).toMatchObject({ recorded: 0, duplicates: 1, failed: 0 });
      expect(store.recordInbound).not.toHaveBeenCalled();
      expect(hooks.customerDocument).not.toHaveBeenCalled();
      expect(hooks.caseSla.caseIdForGroup).not.toHaveBeenCalled();
    });

    it('copies nothing for an echo, an unknown group or a message without a file', async () => {
      const copyMedia = vi.fn(async () => ours);
      const store = fakeStore();
      await recordSubmissionGroupInbound(
        store,
        channel,
        [
          docMsg({ id: 'e', fromMe: true }),
          docMsg({ id: 'u', waGroupId: 'other@g.us' }),
          msg({ id: 't' }),
          docMsg({ id: 'n', media: null }),
          docMsg({ id: 'l', type: 'location' }),
        ],
        { copyMedia }
      );
      expect(copyMedia).not.toHaveBeenCalled();
      expect(store.reconcileEcho).toHaveBeenCalledTimes(1);
      expect(recordedMedia(store)).toEqual([null, null, pdf]);
    });
  });
});
