import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'key' }));

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

import {
  cachedChannelLoader,
  GROUP_TABLE,
  isBackfillCandidate,
  MISSING_RPC_MESSAGE,
  parseBackfillArgs,
  runGroupMediaBackfill,
  SUBMISSION_TABLE,
  type BackfillDeps,
  type BackfillOptions,
} from './media-backfill';
import { fakeSupabase, type FakeDb } from './test-db';

const ACCT = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const CHANNEL = 'cfg-1';
const BUCKET = 'https://crm.example/storage/v1/object/public/chat-media/';
const OURS = `${BUCKET}account-${ACCT}/inbound/copy.jpg`;
const PREFIXED = `https://crm.example/supabase/storage/v1/object/public/chat-media/account-${ACCT}/inbound/old.jpg`;
const WHAPI = (n: number) => `https://whapi.example/media/file-${n}.jpg`;

function channel(over: Partial<WhatsAppChannel> = {}): WhatsAppChannel {
  return {
    id: CHANNEL,
    accountId: ACCT,
    provider: 'whapi',
    label: null,
    phoneNumberId: 'p',
    wabaId: null,
    accessToken: 'token',
    appSecret: null,
    isPrimary: true,
    mirrorInboundMedia: true,
    status: 'connected',
    isPersonal: false,
    personalUserId: null,
    ...over,
  };
}

function media(link: string | null, id = 'm-1') {
  return {
    id,
    link,
    mime_type: 'image/jpeg',
    filename: 'f.jpg',
    file_size: 10,
  };
}

function groupRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    account_id: ACCT,
    group_id: 'g-1',
    wa_message_id: `wa-${id}`,
    direction: 'in',
    type: 'image',
    body: null,
    media: media(WHAPI(1)),
    created_at: '2026-11-10T08:00:00.000Z',
    ...over,
  };
}

function sgRow(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    account_id: ACCT,
    group_id: 'sg-1',
    wa_message_id: `wa-sg-${id}`,
    direction: 'in',
    type: 'document',
    body: null,
    media: media(WHAPI(id)),
    wa_timestamp: '2026-11-12T00:00:00.000Z',
    created_at: '2026-11-12T00:00:05.000Z',
    ...over,
  };
}

function setup(
  tables: { groups?: object[]; sg?: object[] },
  over: Partial<BackfillDeps> = {},
  rpc?: FakeDb['rpc']
) {
  const db: FakeDb = {
    tables: {
      whatsapp_groups: [
        {
          id: 'g-1',
          account_id: ACCT,
          channel_id: CHANNEL,
          wa_group_id: '120363000000000001@g.us',
        },
      ],
      submission_groups: [
        {
          id: 'sg-1',
          account_id: ACCT,
          channel_id: CHANNEL,
          wa_group_id: '120363000000000002@g.us',
        },
      ],
      [GROUP_TABLE]: (tables.groups ?? []) as Record<string, unknown>[],
      [SUBMISSION_TABLE]: (tables.sg ?? []) as Record<string, unknown>[],
    },
    rpc,
    writes: [],
  };
  const admin = fakeSupabase(db) as unknown as SupabaseClient;
  const lines: string[] = [];
  const deps: BackfillDeps = {
    admin,
    loadChannel: vi.fn(async () => channel()),
    copyGroupMessageMedia: vi.fn(async () => undefined),
    resolveInboundMediaUrl: vi.fn(async () => OURS),
    sleep: vi.fn(async () => undefined),
    log: (line) => lines.push(line),
    ...over,
  };
  return { db, deps, lines };
}

const APPLY: BackfillOptions = {
  apply: true,
  paceMs: 500,
  limit: null,
  only: null,
};
const DRY: BackfillOptions = { ...APPLY, apply: false };

/** A copy that points the row at our bucket, as the real one would. */
function copyingTo(db: () => FakeDb, link: string) {
  return vi.fn(async (_a: unknown, _c: unknown, m: { id: string }) => {
    const row = db().tables[GROUP_TABLE].find((r) => r.wa_message_id === m.id);
    if (row) row.media = { ...(row.media as object), link };
  });
}

describe('runGroupMediaBackfill', () => {
  it('dry run counts and lists candidates, downloads and writes nothing', async () => {
    const { db, deps, lines } = setup(
      {
        groups: [
          groupRow('a'),
          groupRow('b', { type: 'document' }),
          groupRow('text', { type: 'text', media: null }),
          groupRow('own', { media: media(OURS) }),
          groupRow('prefixed', { media: media(PREFIXED) }),
          groupRow('nolink', { media: media(null) }),
          groupRow('nomedia', { media: null }),
        ],
        sg: [sgRow(1), sgRow(2, { direction: 'out' })],
      },
      {},
      { sg_set_inbound_media_link: () => ({ data: true }) }
    );
    const summary = await runGroupMediaBackfill(deps, DRY);

    expect(summary.candidates).toEqual({
      [GROUP_TABLE]: { image: 1, document: 1 },
      [SUBMISSION_TABLE]: { document: 1 },
    });
    expect(lines).toEqual([
      `a ${GROUP_TABLE} image candidate`,
      `b ${GROUP_TABLE} document candidate`,
      `1 ${SUBMISSION_TABLE} document candidate`,
    ]);
    expect(db.writes).toEqual([]);
    expect(deps.loadChannel).not.toHaveBeenCalled();
    expect(deps.copyGroupMessageMedia).not.toHaveBeenCalled();
    expect(deps.resolveInboundMediaUrl).not.toHaveBeenCalled();
    expect(Object.values(summary.outcomes).every((n) => n === 0)).toBe(true);
  });

  it('reports a WhatsApp group row copied once the row carries our link', async () => {
    let db: FakeDb | null = null;
    const copy = copyingTo(() => db as FakeDb, OURS);
    const s = setup(
      { groups: [groupRow('a')] },
      { copyGroupMessageMedia: copy }
    );
    db = s.db;
    const summary = await runGroupMediaBackfill(s.deps, APPLY);

    expect(copy).toHaveBeenCalledTimes(1);
    const [admin, load, message] = copy.mock.calls[0] as unknown as [
      unknown,
      () => WhatsAppChannel,
      Record<string, unknown>,
    ];
    expect(admin).toBe(s.deps.admin);
    expect(load().id).toBe(CHANNEL);
    expect(message).toEqual({
      id: 'wa-a',
      waGroupId: '120363000000000001@g.us',
      fromMe: false,
      senderWaId: null,
      senderName: null,
      type: 'image',
      body: null,
      media: media(WHAPI(1)),
      sentAt: '2026-11-10T08:00:00.000Z',
    });
    expect(summary.outcomes.copied).toBe(1);
    expect(s.lines).toContain(`a ${GROUP_TABLE} copied`);
  });

  it('reports a WhatsApp group row left as it was as link-dead', async () => {
    const { deps, lines } = setup({ groups: [groupRow('a')] });
    const summary = await runGroupMediaBackfill(deps, APPLY);
    expect(summary.outcomes['link-dead']).toBe(1);
    expect(lines).toContain(`a ${GROUP_TABLE} link-dead`);
  });

  it('reports a WhatsApp group row another writer changed as changed-meanwhile', async () => {
    let db: FakeDb | null = null;
    const copy = vi.fn(async () => {
      (db as FakeDb).tables[GROUP_TABLE][0].media = null;
    });
    const s = setup(
      { groups: [groupRow('a')] },
      { copyGroupMessageMedia: copy }
    );
    db = s.db;
    const summary = await runGroupMediaBackfill(s.deps, APPLY);
    expect(summary.outcomes['changed-meanwhile']).toBe(1);
  });

  it('writes a submission group copy through the RPC with the link it read', async () => {
    const rpc = vi.fn(() => ({ data: true }));
    const { deps, lines, db } = setup(
      { sg: [sgRow(7)] },
      {},
      { sg_set_inbound_media_link: rpc }
    );
    const summary = await runGroupMediaBackfill(deps, APPLY);

    expect(deps.resolveInboundMediaUrl).toHaveBeenCalledWith(
      {
        id: 'wa-sg-7',
        timestamp: String(Date.parse('2026-11-12T00:00:00.000Z') / 1000),
        media: {
          id: 'm-1',
          link: WHAPI(7),
          mimeType: 'image/jpeg',
          filename: 'f.jpg',
          fileSize: 10,
        },
      },
      expect.objectContaining({ id: CHANNEL }),
      { accountId: ACCT }
    );
    expect(rpc).toHaveBeenCalledWith({
      p_message_id: 7,
      p_account_id: ACCT,
      p_expected_link: WHAPI(7),
      p_link: OURS,
    });
    expect(db.writes).toEqual([]);
    expect(summary.outcomes.copied).toBe(1);
    expect(lines).toContain(`7 ${SUBMISSION_TABLE} copied`);
  });

  it('falls back to created_at when the gateway time is missing', async () => {
    const { deps } = setup(
      { sg: [sgRow(7, { wa_timestamp: null })] },
      {},
      { sg_set_inbound_media_link: () => ({ data: true }) }
    );
    await runGroupMediaBackfill(deps, APPLY);
    const [message] = vi.mocked(deps.resolveInboundMediaUrl).mock.calls[0];
    expect(message.timestamp).toBe(
      String(Math.floor(Date.parse('2026-11-12T00:00:05.000Z') / 1000))
    );
  });

  it('reports link-dead and calls no RPC when the mirror answers with Whapi’s link', async () => {
    const rpc = vi.fn(() => ({ data: true }));
    const { deps, lines } = setup(
      { sg: [sgRow(7), sgRow(8)] },
      {
        resolveInboundMediaUrl: vi
          .fn()
          .mockResolvedValueOnce(WHAPI(7))
          .mockResolvedValueOnce(null),
      },
      { sg_set_inbound_media_link: rpc }
    );
    const summary = await runGroupMediaBackfill(deps, APPLY);
    expect(rpc).not.toHaveBeenCalled();
    expect(summary.outcomes['link-dead']).toBe(2);
    expect(lines).toContain(`7 ${SUBMISSION_TABLE} link-dead`);
  });

  it('does not accept another account’s copy as ours', async () => {
    const rpc = vi.fn(() => ({ data: true }));
    const { deps } = setup(
      { sg: [sgRow(7)] },
      {
        resolveInboundMediaUrl: vi.fn(
          async () => `${BUCKET}account-${OTHER}/inbound/x.jpg`
        ),
      },
      { sg_set_inbound_media_link: rpc }
    );
    const summary = await runGroupMediaBackfill(deps, APPLY);
    expect(rpc).not.toHaveBeenCalled();
    expect(summary.outcomes['link-dead']).toBe(1);
  });

  it('reports changed-meanwhile when the RPC answers false', async () => {
    const { deps, lines } = setup(
      { sg: [sgRow(7)] },
      {},
      { sg_set_inbound_media_link: () => ({ data: false }) }
    );
    const summary = await runGroupMediaBackfill(deps, APPLY);
    expect(summary.outcomes['changed-meanwhile']).toBe(1);
    expect(lines).toContain(`7 ${SUBMISSION_TABLE} changed-meanwhile`);
  });

  it('reports failed with the code only when the RPC errors otherwise', async () => {
    const { deps, lines } = setup(
      { sg: [sgRow(7)] },
      {},
      {
        sg_set_inbound_media_link: () => ({
          error: { code: '42501', message: 'secret detail' },
        }),
      }
    );
    const summary = await runGroupMediaBackfill(deps, APPLY);
    expect(summary.outcomes.failed).toBe(1);
    expect(lines).toEqual([`7 ${SUBMISSION_TABLE} failed (42501)`]);
  });

  it.each(['PGRST202', '42883'])(
    'stops the submission group phase when the RPC is missing (%s)',
    async (code) => {
      let db: FakeDb | null = null;
      const s = setup(
        { groups: [groupRow('a')], sg: [sgRow(7), sgRow(8)] },
        { copyGroupMessageMedia: copyingTo(() => db as FakeDb, OURS) },
        { sg_set_inbound_media_link: () => ({ error: { code } }) }
      );
      db = s.db;
      const summary = await runGroupMediaBackfill(s.deps, APPLY);

      expect(summary.stopped).toBe(MISSING_RPC_MESSAGE);
      expect(summary.outcomes.copied).toBe(1);
      expect(s.deps.resolveInboundMediaUrl).toHaveBeenCalledTimes(1);
      expect(s.lines).toEqual([
        `a ${GROUP_TABLE} copied`,
        `7 ${SUBMISSION_TABLE} stopped: ${MISSING_RPC_MESSAGE}`,
      ]);
    }
  );

  it('skips a number that opted out of copies, in both tables', async () => {
    const rpc = vi.fn(() => ({ data: true }));
    const { deps, lines } = setup(
      { groups: [groupRow('a')], sg: [sgRow(7)] },
      {
        loadChannel: vi.fn(async () => channel({ mirrorInboundMedia: false })),
      },
      { sg_set_inbound_media_link: rpc }
    );
    const summary = await runGroupMediaBackfill(deps, APPLY);
    expect(summary.outcomes['opted-out']).toBe(2);
    expect(deps.copyGroupMessageMedia).not.toHaveBeenCalled();
    expect(deps.resolveInboundMediaUrl).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(lines).toEqual([
      `a ${GROUP_TABLE} opted-out`,
      `7 ${SUBMISSION_TABLE} opted-out`,
    ]);
  });

  it('still copies an OpenWA number whatever its opt-out says', async () => {
    const { deps } = setup(
      { sg: [sgRow(7)] },
      {
        loadChannel: vi.fn(async () =>
          channel({ provider: 'openwa', mirrorInboundMedia: false })
        ),
      },
      { sg_set_inbound_media_link: () => ({ data: true }) }
    );
    const summary = await runGroupMediaBackfill(deps, APPLY);
    expect(summary.outcomes.copied).toBe(1);
  });

  it('refuses a channel of another account', async () => {
    const { deps } = setup(
      { sg: [sgRow(7)] },
      { loadChannel: vi.fn(async () => channel({ accountId: OTHER })) },
      { sg_set_inbound_media_link: () => ({ data: true }) }
    );
    const summary = await runGroupMediaBackfill(deps, APPLY);
    expect(summary.outcomes.failed).toBe(1);
    expect(deps.resolveInboundMediaUrl).not.toHaveBeenCalled();
  });

  it('paces downloads, honours --limit and --only', async () => {
    const { deps } = setup(
      { groups: [groupRow('a')], sg: [sgRow(1), sgRow(2), sgRow(3)] },
      {},
      { sg_set_inbound_media_link: () => ({ data: true }) }
    );
    const summary = await runGroupMediaBackfill(deps, {
      ...APPLY,
      limit: 2,
      only: 'submission-groups',
    });
    expect(deps.copyGroupMessageMedia).not.toHaveBeenCalled();
    expect(deps.resolveInboundMediaUrl).toHaveBeenCalledTimes(2);
    expect(deps.sleep).toHaveBeenCalledTimes(1);
    expect(deps.sleep).toHaveBeenCalledWith(500);
    expect(summary.candidates[SUBMISSION_TABLE]).toEqual({ document: 3 });
    expect(summary.outcomes.copied).toBe(2);
  });
});

describe('isBackfillCandidate', () => {
  const row = (link: string | null, type = 'image') => ({
    account_id: ACCT,
    type,
    media: media(link),
  });
  it('never selects a row already on our bucket, with or without /supabase', () => {
    expect(isBackfillCandidate(row(OURS))).toBe(false);
    expect(isBackfillCandidate(row(PREFIXED))).toBe(false);
  });
  it('selects a gateway link or another account’s object', () => {
    expect(isBackfillCandidate(row(WHAPI(1)))).toBe(true);
    expect(
      isBackfillCandidate(row(`${BUCKET}account-${OTHER}/inbound/x.jpg`))
    ).toBe(true);
  });
  it('skips rows without a file kind or a link', () => {
    expect(isBackfillCandidate(row(WHAPI(1), 'text'))).toBe(false);
    expect(isBackfillCandidate(row(null))).toBe(false);
  });
});

describe('parseBackfillArgs', () => {
  it('defaults to a paced dry run over both tables', () => {
    expect(parseBackfillArgs([])).toEqual({
      kind: 'run',
      options: { apply: false, paceMs: 500, limit: null, only: null },
    });
  });
  it('reads every flag, spaced or with =', () => {
    expect(
      parseBackfillArgs([
        '--apply',
        '--pace-ms',
        '0',
        '--limit=5',
        '--only',
        'groups',
      ])
    ).toEqual({
      kind: 'run',
      options: { apply: true, paceMs: 0, limit: 5, only: 'groups' },
    });
  });
  it('answers help and refuses what it does not know', () => {
    expect(parseBackfillArgs(['--apply', '--help'])).toEqual({ kind: 'help' });
    expect(parseBackfillArgs(['--force']).kind).toBe('error');
    expect(parseBackfillArgs(['--limit', '0']).kind).toBe('error');
    expect(parseBackfillArgs(['--limit']).kind).toBe('error');
    expect(parseBackfillArgs(['--pace-ms', '-1']).kind).toBe('error');
    expect(parseBackfillArgs(['--only', 'all']).kind).toBe('error');
  });
});

describe('cachedChannelLoader', () => {
  it('reads and decrypts each number once', async () => {
    const db: FakeDb = {
      tables: {
        whatsapp_config: [
          {
            id: CHANNEL,
            account_id: ACCT,
            provider: 'whapi',
            label: null,
            phone_number_id: 'p',
            waba_id: null,
            access_token: 'cipher',
            app_secret: null,
            is_primary: true,
            mirror_inbound_media: false,
            status: 'connected',
          },
        ],
      },
    };
    const admin = fakeSupabase(db) as unknown as SupabaseClient;
    const from = vi.spyOn(admin, 'from');
    const load = cachedChannelLoader(admin);
    const first = await load(CHANNEL);
    const again = await load(CHANNEL);
    expect(again).toBe(first);
    expect(first?.mirrorInboundMedia).toBe(false);
    expect(first?.accessToken).toBe('key');
    expect(from).toHaveBeenCalledTimes(1);
    expect(await load('gone')).toBeNull();
  });
});
