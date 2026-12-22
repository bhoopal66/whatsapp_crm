import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  ChannelError,
  describeChannel,
  isRoutingSurface,
  loadAutomationNumber,
  loadChannels,
  loadLinkedChannelsForHealth,
  pickByProvider,
  primaryChannel,
  resolveAiReplyChannel,
  resolveBotChannel,
  resolveChannelByProvider,
  resolveChannelForSurface,
  resolveReplyChannel,
  resolveSendChannel,
  resolveSendTarget,
  resolveSurfaceNumbers,
  isWhatsAppProvider,
  newChatProvider,
  ROUTING_SURFACES,
  type WhatsAppChannel,
} from './channels';
import { encrypt } from './encryption';
import { pickChannelForUser } from './stand-in';

// ------------------------------------------------------------
// Chainable Supabase stub scripted per table, in the style of
// resolve-conversation.test.ts. `whatsapp_config` terminates on the
// awaited builder, `whatsapp_routes` and `messages` on maybeSingle().
// ------------------------------------------------------------
interface ConfigRow {
  id: string;
  provider: string;
  is_primary: boolean;
  access_token?: string;
  app_secret?: string | null;
  label?: string | null;
  phone_number_id?: string;
  waba_id?: string | null;
  mirror_inbound_media?: boolean | null;
  status?: string;
  created_at?: string;
  is_personal?: boolean;
  automation_only?: boolean;
  access_restricted?: boolean;
  user_id?: string | null;
}

interface Script {
  configs?: ConfigRow[];
  configError?: { message: string } | null;
  /** whatsapp_routes row for the requested surface. */
  route?: { config_id: string } | null;
  /** messages: provider of the last inbound message on the thread. */
  lastInboundProvider?: string | null;
  /** messages: exact channel of the last inbound message (migration 060). */
  lastInboundChannelId?: string | null;
  /** conversations.channel_id — the number the thread is on. */
  threadChannelId?: string | null;
  /** messages that went out, newest first. */
  sent?: Array<
    Partial<Record<'channel_id' | 'status' | 'sender_type', string>>
  >;
  /** whatsapp_channel_members config ids for the sending user. */
  allocations?: string[];
  /** conversations.send_channel_id — a person's pin (migration 061). */
  pinnedChannelId?: string | null;
  /** conversations.personal_owner_id — a personal chat (migration 191). */
  personalOwnerId?: string | null;
  /** Other people's allocations: { config_id, user_id }. */
  otherAllocations?: Array<{ config_id: string; user_id: string }>;
  /** profiles.account_role of the sender. */
  senderRole?: string;
  /** The read of the chat that fails. */
  unread?: 'conversation' | 'last sent' | 'last inbound';
  /**
   * The numbers that share new work, each with the chats it started today
   * (migration 466). Absent: the workspace does not share.
   */
  loads?: Record<string, number>;
  /** What the function answers instead. */
  loadAnswer?: { data: unknown; error: { message: string } | null };
}

function row(r: ConfigRow) {
  return {
    id: r.id,
    account_id: 'acct-1',
    provider: r.provider,
    label: r.label ?? null,
    phone_number_id: r.phone_number_id ?? `pnid-${r.id}`,
    waba_id: r.waba_id ?? null,
    access_token: r.access_token ?? encrypt(`token-${r.id}`),
    app_secret: r.app_secret === undefined ? null : r.app_secret,
    is_primary: r.is_primary,
    mirror_inbound_media: r.mirror_inbound_media ?? true,
    status: r.status ?? 'connected',
    created_at: r.created_at ?? null,
    is_personal: r.is_personal ?? false,
    automation_only: r.automation_only ?? false,
    access_restricted: r.access_restricted ?? false,
    user_id: r.user_id ?? null,
  };
}

/** One read: several may be on their way at once. */
function readOf(table: string, script: Script) {
  /** What a `messages` read leaves out; the one of the last inbound nothing. */
  const leftOut: Array<[column: string, value: unknown]> = [];
  /** What it asks for: a column, and its values. */
  let among: [column: string, values: unknown[]] | null = null;
  const failing = (read: Script['unread']) =>
    script.unread === read ? { message: 'statement timeout' } : null;
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: () => builder,
    neq: (column: string, value: unknown) => {
      leftOut.push([column, value]);
      return builder;
    },
    not: (column: string, _is: string, value: unknown) => {
      leftOut.push([column, value]);
      return builder;
    },
    in: (column: string, values: unknown[]) => {
      among = [column, values];
      return builder;
    },
    order: () => {
      if (table === 'whatsapp_config') {
        return Promise.resolve({
          data: script.configError ? null : (script.configs ?? []).map(row),
          error: script.configError ?? null,
        });
      }
      return builder;
    },
    limit: () => builder,
    maybeSingle: () => {
      if (table === 'whatsapp_routes') {
        return Promise.resolve({ data: script.route ?? null, error: null });
      }
      if (table === 'messages' && leftOut.length > 0) {
        const last = script.sent
          ?.map((m): Record<string, unknown> => ({
            channel_id: null,
            sender_type: 'bot',
            provider: script.configs?.find((c) => c.id === m.channel_id)
              ?.provider,
            ...m,
          }))
          .find(
            (m) =>
              leftOut.every(([column, value]) => m[column] !== value) &&
              (!among || among[1].includes(m[among[0]]))
          );
        return Promise.resolve({
          data: last ?? null,
          error: failing('last sent'),
        });
      }
      if (table === 'messages') {
        return Promise.resolve({
          data:
            script.lastInboundProvider || script.lastInboundChannelId
              ? {
                  provider: script.lastInboundProvider ?? null,
                  channel_id: script.lastInboundChannelId ?? null,
                }
              : null,
          error: failing('last inbound'),
        });
      }
      if (table === 'profiles') {
        return Promise.resolve({
          data: { account_role: script.senderRole ?? 'agent' },
          error: null,
        });
      }
      if (table === 'conversations') {
        return Promise.resolve({
          data: {
            channel_id: script.threadChannelId ?? null,
            send_channel_id: script.pinnedChannelId ?? null,
            personal_owner_id: script.personalOwnerId ?? null,
          },
          error: failing('conversation'),
        });
      }
      return Promise.resolve({ data: null, error: null });
    },
    // `whatsapp_channel_members` terminates on the awaited builder.
    then: (resolve: (v: unknown) => void) =>
      resolve({
        data:
          table === 'whatsapp_channel_members'
            ? [
                ...(script.allocations ?? []).map((config_id) => ({
                  config_id,
                  user_id: 'user-1',
                })),
                ...(script.otherAllocations ?? []),
              ]
            : null,
        error: null,
      }),
  };
  return builder;
}

function makeDb(script: Script): SupabaseClient {
  return {
    from: (table: string) => readOf(table, script),
    rpc: async () =>
      script.loadAnswer ?? {
        data: {
          on: !!script.loads,
          numbers: Object.entries(script.loads ?? {}).map(([id, recent]) => ({
            id,
            today: recent,
            limit: 50,
            campaign_limit: 25,
            recent,
            last_at: null,
            groups: 0,
            linked_at: null,
          })),
        },
        error: null,
      },
  } as unknown as SupabaseClient;
}

const WHAPI: ConfigRow = {
  id: 'cfg-whapi',
  provider: 'whapi',
  is_primary: true,
};
const META: ConfigRow = { id: 'cfg-meta', provider: 'meta', is_primary: false };

describe('loadChannels', () => {
  it('decrypts credentials so callers never touch encryption', async () => {
    const channels = await loadChannels(makeDb({ configs: [WHAPI] }), 'acct-1');
    expect(channels).toHaveLength(1);
    expect(channels[0].accessToken).toBe('token-cfg-whapi');
  });

  it('decrypts a Meta app secret when one is stored', async () => {
    const channels = await loadChannels(
      makeDb({ configs: [{ ...META, app_secret: encrypt('shh') }] }),
      'acct-1'
    );
    expect(channels[0].appSecret).toBe('shh');
  });

  it('leaves appSecret null for a Whapi row', async () => {
    const channels = await loadChannels(makeDb({ configs: [WHAPI] }), 'acct-1');
    expect(channels[0].appSecret).toBeNull();
  });

  it('treats a NULL mirror flag as enabled — the column postdates old rows', async () => {
    const channels = await loadChannels(
      makeDb({ configs: [{ ...WHAPI, mirror_inbound_media: null }] }),
      'acct-1'
    );
    expect(channels[0].mirrorInboundMedia).toBe(true);
  });

  it('fails loudly when a token will not decrypt, rather than reading as unconfigured', async () => {
    // A row written under a rotated ENCRYPTION_KEY. Returning nothing
    // here would surface as "WhatsApp not configured", which sends an
    // operator hunting in entirely the wrong place.
    const db = makeDb({
      configs: [{ ...WHAPI, access_token: 'not-valid-ciphertext' }],
    });
    await expect(loadChannels(db, 'acct-1')).rejects.toThrow(ChannelError);
    await expect(loadChannels(db, 'acct-1')).rejects.toThrow(/ENCRYPTION_KEY/);
  });

  it('surfaces a query failure as a typed error, without the database wording', async () => {
    const db = makeDb({ configError: { message: 'connection reset' } });
    const err = await loadChannels(db, 'acct-1').catch((e) => e);
    expect(err).toBeInstanceOf(ChannelError);
    expect(err.code).toBe('channel_lookup_failed');
    // The raw text is logged, not returned: it can reach a browser.
    expect(err.message).not.toMatch(/connection reset/);
  });

  it('returns an empty list when nothing is connected', async () => {
    expect(await loadChannels(makeDb({ configs: [] }), 'acct-1')).toEqual([]);
  });

  it('leaves out the number for automatic messages (443): nobody picks it', async () => {
    const auto: ConfigRow = {
      id: 'auto',
      provider: 'openwa',
      is_primary: false,
      automation_only: true,
    };
    const channels = await loadChannels(
      makeDb({ configs: [auto, WHAPI] }),
      'acct-1'
    );
    expect(channels.map((c) => c.id)).toEqual(['cfg-whapi']);
    // Nor does its unreadable token stop the others, or stand in for them.
    expect(
      await loadChannels(
        makeDb({ configs: [{ ...auto, access_token: 'not-valid' }] }),
        'acct-1'
      )
    ).toEqual([]);
  });
});

describe('loadAutomationNumber (443)', () => {
  function adminDb(data: unknown, error: { message: string } | null = null) {
    const filters: unknown[][] = [];
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (...args: unknown[]) => (filters.push(['eq', ...args]), builder),
      not: (...args: unknown[]) => (filters.push(['not', ...args]), builder),
      maybeSingle: async () => ({ data, error }),
    };
    return {
      db: { from: () => builder } as unknown as SupabaseClient,
      filters,
    };
  }
  const stored = {
    ...row({
      id: 'auto',
      provider: 'openwa',
      is_primary: false,
      automation_only: true,
    }),
    automation_fallback: true,
  };

  it("is this workspace's, once a phone has linked to it", async () => {
    const { db, filters } = adminDb(stored);
    const found = await loadAutomationNumber(db, 'acct-1');
    expect(found).toMatchObject({
      channel: { id: 'auto', accessToken: 'token-auto', automationOnly: true },
      fallback: true,
    });
    expect(filters).toEqual([
      ['eq', 'account_id', 'acct-1'],
      ['eq', 'automation_only', true],
      ['not', 'connected_at', 'is', null],
    ]);
  });

  it('is null without one, and a failed read is not "none"', async () => {
    expect(await loadAutomationNumber(adminDb(null).db, 'acct-1')).toBeNull();
    await expect(
      loadAutomationNumber(adminDb(null, { message: 'down' }).db, 'acct-1')
    ).rejects.toThrow(ChannelError);
  });
});

describe('loadLinkedChannelsForHealth', () => {
  function adminDb(rows: unknown[], error: { message: string } | null = null) {
    const filters: Array<[string, unknown]> = [];
    const builder: Record<string, unknown> = {
      select: () => builder,
      in: (col: string, value: unknown) => {
        filters.push([col, value]);
        return builder;
      },
      order: () => Promise.resolve({ data: error ? null : rows, error }),
    };
    return {
      db: { from: () => builder } as unknown as SupabaseClient,
      filters,
    };
  }

  it('reads Whapi and OpenWA rows across every account, decrypted', async () => {
    const { db, filters } = adminDb([
      row({ id: 'w1', provider: 'whapi', is_primary: true }),
      {
        ...row({ id: 'w2', provider: 'openwa', is_primary: false }),
        account_id: 'acct-2',
      },
    ]);
    const channels = await loadLinkedChannelsForHealth(db);
    expect(channels.map((c) => [c.id, c.accountId, c.accessToken])).toEqual([
      ['w1', 'acct-1', 'token-w1'],
      ['w2', 'acct-2', 'token-w2'],
    ]);
    // Linked devices only (never Meta), and no account filter — the
    // monitor sweeps the install.
    expect(filters).toEqual([['provider', ['whapi', 'openwa']]]);
  });

  it('skips an undecryptable row instead of failing the sweep', async () => {
    const { db } = adminDb([
      row({
        id: 'w1',
        provider: 'whapi',
        is_primary: true,
        access_token: 'garbage',
      }),
      row({ id: 'w2', provider: 'whapi', is_primary: false }),
    ]);
    const channels = await loadLinkedChannelsForHealth(db);
    expect(channels.map((c) => c.id)).toEqual(['w2']);
  });

  it('returns nothing, without throwing, when every row is unreadable', async () => {
    const { db } = adminDb([
      row({
        id: 'w1',
        provider: 'whapi',
        is_primary: true,
        access_token: 'garbage',
      }),
    ]);
    expect(await loadLinkedChannelsForHealth(db)).toEqual([]);
  });

  it('surfaces a query failure as a typed error', async () => {
    const { db } = adminDb([], { message: 'connection reset' });
    const err = await loadLinkedChannelsForHealth(db).catch((e) => e);
    expect(err).toBeInstanceOf(ChannelError);
    expect(err.message).not.toMatch(/connection reset/);
  });
});

describe('primaryChannel', () => {
  const mk = (p: string, isPrimary: boolean) =>
    ({ id: p, provider: p, isPrimary }) as unknown as WhatsAppChannel;

  it('picks the flagged primary', () => {
    expect(
      primaryChannel([mk('whapi', false), mk('meta', true)])?.provider
    ).toBe('meta');
  });

  it('falls back to the first row when no primary is flagged', () => {
    // Can happen if an admin deleted the primary. Returning null would
    // read as "not configured" while a perfectly usable channel exists.
    expect(
      primaryChannel([mk('whapi', false), mk('meta', false)])?.provider
    ).toBe('whapi');
  });

  it('prefers a Whapi number, then an OpenWA one, over the Meta number', () => {
    // Sorted by provider, Meta comes first; a free-form fallback send
    // from it is refused outside the 24h window.
    expect(
      primaryChannel([mk('meta', false), mk('openwa', false)])?.provider
    ).toBe('openwa');
    expect(
      primaryChannel([
        mk('meta', false),
        mk('openwa', false),
        mk('whapi', false),
      ])?.provider
    ).toBe('whapi');
  });

  it('is null only when nothing is connected', () => {
    expect(primaryChannel([])).toBeNull();
  });
});

describe('resolveChannelForSurface', () => {
  it('uses an explicit route when the admin set one', async () => {
    const db = makeDb({
      configs: [WHAPI, META],
      route: { config_id: 'cfg-meta' },
    });
    const ch = await resolveChannelForSurface(db, 'acct-1', 'broadcast');
    expect(ch.provider).toBe('meta');
  });

  it('falls back to the primary when no route exists', async () => {
    const db = makeDb({ configs: [WHAPI, META], route: null });
    const ch = await resolveChannelForSurface(db, 'acct-1', 'inbox');
    expect(ch.provider).toBe('whapi');
  });

  it('falls back to the primary when a route points at a deleted channel', async () => {
    // The FK cascades, so this should not happen — but failing a
    // customer-visible send over stale config would be worse.
    const db = makeDb({
      configs: [WHAPI, META],
      route: { config_id: 'cfg-gone' },
    });
    const ch = await resolveChannelForSurface(db, 'acct-1', 'broadcast');
    expect(ch.provider).toBe('whapi');
  });

  it('throws a 400 "not configured" when the account has no channels', async () => {
    const db = makeDb({ configs: [] });
    await expect(
      resolveChannelForSurface(db, 'acct-1', 'inbox')
    ).rejects.toMatchObject({
      code: 'whatsapp_not_configured',
      status: 400,
    });
  });

  it('behaves as a single-channel install did when only one channel exists', async () => {
    const db = makeDb({ configs: [WHAPI], route: null });
    for (const surface of ROUTING_SURFACES) {
      const ch = await resolveChannelForSurface(db, 'acct-1', surface);
      expect(ch.provider).toBe('whapi');
    }
  });
});

describe('resolveReplyChannel', () => {
  it('replies on the number the customer last wrote to', async () => {
    const db = makeDb({ configs: [WHAPI, META], lastInboundProvider: 'meta' });
    const ch = await resolveReplyChannel(db, 'acct-1', 'conv-1');
    expect(ch.provider).toBe('meta');
  });

  it('falls back to the inbox route for a thread with no inbound history', async () => {
    // Agent-initiated first contact: nothing to follow, so the
    // configured inbox channel decides.
    const db = makeDb({
      configs: [WHAPI, META],
      lastInboundProvider: null,
      route: { config_id: 'cfg-meta' },
    });
    const ch = await resolveReplyChannel(db, 'acct-1', 'conv-1');
    expect(ch.provider).toBe('meta');
  });

  it('still replies when the channel that carried the thread was disconnected', async () => {
    const db = makeDb({
      configs: [WHAPI],
      lastInboundProvider: 'meta',
      route: null,
    });
    const ch = await resolveReplyChannel(db, 'acct-1', 'conv-1');
    expect(ch.provider).toBe('whapi');
  });
});

describe('resolveSendChannel — provider pin', () => {
  it('sends on the pinned provider even when the customer last wrote to the other one', async () => {
    // Contact detail → Send template: an approved template belongs on
    // the Meta number regardless of thread history.
    const db = makeDb({ configs: [WHAPI, META], lastInboundProvider: 'whapi' });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      'meta'
    );
    expect(ch.provider).toBe('meta');
  });

  it('sends on the pinned provider over the surface route', async () => {
    // Contact detail → Send message: a plain text goes out on Whapi
    // even when the admin routed the inbox to Meta.
    const db = makeDb({
      configs: [WHAPI, META],
      lastInboundProvider: null,
      route: { config_id: 'cfg-meta' },
    });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      'whapi'
    );
    expect(ch.provider).toBe('whapi');
  });

  it('falls back to the normal rules when the pinned provider is not connected', async () => {
    // Single-channel install: the button keeps working on whatever
    // number exists rather than failing.
    const db = makeDb({ configs: [WHAPI], lastInboundProvider: null });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      'meta'
    );
    expect(ch.provider).toBe('whapi');
  });

  it('follows the customer when no provider is pinned', async () => {
    const db = makeDb({ configs: [WHAPI, META], lastInboundProvider: 'meta' });
    const ch = await resolveSendChannel(db, 'acct-1', 'inbox', 'conv-1', null);
    expect(ch.provider).toBe('meta');
  });

  it('resolveChannelByProvider returns null rather than throwing for a missing provider', async () => {
    const db = makeDb({ configs: [WHAPI] });
    expect(await resolveChannelByProvider(db, 'acct-1', 'meta')).toBeNull();
    expect((await resolveChannelByProvider(db, 'acct-1', 'whapi'))?.id).toBe(
      'cfg-whapi'
    );
  });

  it('isWhatsAppProvider guards an API body value', () => {
    expect(isWhatsAppProvider('whapi')).toBe(true);
    expect(isWhatsAppProvider('meta')).toBe(true);
    expect(isWhatsAppProvider('openwa')).toBe(true);
    expect(isWhatsAppProvider('twilio')).toBe(false);
    expect(isWhatsAppProvider(undefined)).toBe(false);
  });
});

// ------------------------------------------------------------
// Migration 060: several Whapi numbers per account, allocated to
// members. `provider` no longer names a number on its own.
// ------------------------------------------------------------
const SALES: ConfigRow = {
  id: 'cfg-sales',
  provider: 'whapi',
  is_primary: true,
  label: 'Sales',
  created_at: '2026-01-01T00:00:00Z',
};
const SUPPORT: ConfigRow = {
  id: 'cfg-support',
  provider: 'whapi',
  is_primary: false,
  label: 'Support',
  created_at: '2026-02-01T00:00:00Z',
};

describe('several Whapi numbers (migration 060)', () => {
  it('replies on the exact number the customer wrote to, not the first of its provider', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      lastInboundProvider: 'whapi',
      lastInboundChannelId: 'cfg-support',
    });
    const ch = await resolveReplyChannel(db, 'acct-1', 'conv-1');
    expect(ch.id).toBe('cfg-support');
  });

  it("breaks a provider-only tie (pre-060 message) with the thread's own number", async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      lastInboundProvider: 'whapi',
      threadChannelId: 'cfg-support',
    });
    const ch = await resolveReplyChannel(db, 'acct-1', 'conv-1');
    expect(ch.id).toBe('cfg-support');
  });

  it('keeps an agent-initiated thread on the number it was started from', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      threadChannelId: 'cfg-support',
    });
    const ch = await resolveSendChannel(db, 'acct-1', 'inbox', 'conv-1');
    expect(ch.id).toBe('cfg-support');
  });

  it("starts a new chat from the sender's allocated number", async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      allocations: ['cfg-support'],
    });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      null,
      'user-1'
    );
    expect(ch.id).toBe('cfg-support');
  });

  it('starts from the route for a sender on no number — the pre-060 behaviour', async () => {
    const db = makeDb({ configs: [SALES, SUPPORT], allocations: [] });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      null,
      'user-1'
    );
    expect(ch.id).toBe('cfg-sales');
  });

  it('a Whapi pin prefers the thread, then the sender allocation, then the primary', async () => {
    const pinned = (script: Script) =>
      resolveSendChannel(
        makeDb({ configs: [SALES, SUPPORT, META], ...script }),
        'acct-1',
        'inbox',
        'conv-1',
        'whapi',
        'user-1'
      ).then((c) => c.id);
    expect(await pinned({ threadChannelId: 'cfg-support' })).toBe(
      'cfg-support'
    );
    expect(await pinned({ allocations: ['cfg-support'] })).toBe('cfg-support');
    expect(await pinned({})).toBe('cfg-sales');
    // A thread on the Meta number does not drag a Whapi pin onto it.
    expect(await pinned({ threadChannelId: 'cfg-meta' })).toBe('cfg-sales');
  });

  it('a bot stays on the thread number when it matches the routed provider', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      route: { config_id: 'cfg-sales' },
      threadChannelId: 'cfg-support',
    });
    const ch = await resolveBotChannel(db, 'acct-1', 'flow', 'conv-1');
    expect(ch.id).toBe('cfg-support');
  });

  it('a bot obeys a cross-provider route even when the thread is on Whapi', async () => {
    const db = makeDb({
      configs: [SALES, META],
      route: { config_id: 'cfg-meta' },
      threadChannelId: 'cfg-sales',
    });
    const ch = await resolveBotChannel(db, 'acct-1', 'automation', 'conv-1');
    expect(ch.id).toBe('cfg-meta');
  });

  it('a bot with no conversation uses the route', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      route: { config_id: 'cfg-support' },
    });
    const ch = await resolveBotChannel(db, 'acct-1', 'automation', null);
    expect(ch.id).toBe('cfg-support');
  });

  it('resolveChannelByProvider picks the primary among several', async () => {
    const db = makeDb({ configs: [SUPPORT, SALES] });
    expect((await resolveChannelByProvider(db, 'acct-1', 'whapi'))?.id).toBe(
      'cfg-sales'
    );
  });

  it('loadChannels orders same-provider numbers oldest first', async () => {
    const db = makeDb({ configs: [SUPPORT, SALES] });
    expect((await loadChannels(db, 'acct-1')).map((c) => c.id)).toEqual([
      'cfg-sales',
      'cfg-support',
    ]);
  });
});

describe('a chat pinned to a number (migration 061)', () => {
  it('sends an agent reply from the pin, not the number the customer wrote to', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT, META],
      lastInboundProvider: 'meta',
      lastInboundChannelId: 'cfg-meta',
      pinnedChannelId: 'cfg-support',
    });
    const ch = await resolveSendChannel(db, 'acct-1', 'inbox', 'conv-1');
    expect(ch.id).toBe('cfg-support');
  });

  it('beats the sender allocation and the surface route', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      route: { config_id: 'cfg-sales' },
      allocations: ['cfg-sales'],
      pinnedChannelId: 'cfg-support',
    });
    expect(
      (
        await resolveSendChannel(
          db,
          'acct-1',
          'inbox',
          'conv-1',
          null,
          'user-1'
        )
      ).id
    ).toBe('cfg-support');
  });

  it('bots answering in the chat follow the pin, even across providers', async () => {
    const db = makeDb({
      configs: [SALES, META],
      route: { config_id: 'cfg-meta' },
      threadChannelId: 'cfg-meta',
      pinnedChannelId: 'cfg-sales',
    });
    expect((await resolveBotChannel(db, 'acct-1', 'flow', 'conv-1')).id).toBe(
      'cfg-sales'
    );
  });

  it('yields to a provider pin of the other kind (Contact screen, Compass)', async () => {
    const db = makeDb({
      configs: [SALES, META],
      pinnedChannelId: 'cfg-meta',
    });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      'whapi'
    );
    expect(ch.id).toBe('cfg-sales');
  });

  it('keeps the pin when the provider pin agrees with it', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      pinnedChannelId: 'cfg-support',
    });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      'whapi'
    );
    expect(ch.id).toBe('cfg-support');
  });

  it('falls back to automatic when the pinned number was disconnected', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      lastInboundChannelId: 'cfg-sales',
      lastInboundProvider: 'whapi',
      pinnedChannelId: 'cfg-gone',
    });
    const ch = await resolveSendChannel(db, 'acct-1', 'inbox', 'conv-1');
    expect(ch.id).toBe('cfg-sales');
  });
});

describe('review fixes (migration 062)', () => {
  it("does not start an unallocated agent's chat on another team's number", async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      otherAllocations: [{ config_id: 'cfg-sales', user_id: 'someone-else' }],
    });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      null,
      'user-1'
    );
    // Sales (the default) belongs to someone else; Support is shared.
    expect(ch.id).toBe('cfg-support');
  });

  it("still starts an admin's chat from the default, whoever it is allocated to", async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      otherAllocations: [{ config_id: 'cfg-sales', user_id: 'someone-else' }],
      senderRole: 'admin',
    });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      null,
      'user-1'
    );
    expect(ch.id).toBe('cfg-sales');
  });

  it('skips one number with an unreadable token instead of failing every number', async () => {
    const db = makeDb({
      configs: [SALES, { ...SUPPORT, access_token: 'garbage:not:ciphertext' }],
    });
    expect((await loadChannels(db, 'acct-1')).map((c) => c.id)).toEqual([
      'cfg-sales',
    ]);
  });

  it('falls back to a Whapi number, not Meta, when no default is flagged', () => {
    const meta = {
      id: 'm',
      provider: 'meta',
      isPrimary: false,
    } as WhatsAppChannel;
    const whapi = {
      id: 'w',
      provider: 'whapi',
      isPrimary: false,
    } as WhatsAppChannel;
    expect(primaryChannel([meta, whapi])?.id).toBe('w');
  });

  it('keeps a Meta pin for a Whapi-preferred send when no Whapi number exists', async () => {
    const db = makeDb({ configs: [META], pinnedChannelId: 'cfg-meta' });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      'whapi'
    );
    expect(ch.id).toBe('cfg-meta');
  });

  it('uses the caller-supplied conversation numbers instead of re-reading them', async () => {
    const db = makeDb({ configs: [SALES, SUPPORT], pinnedChannelId: null });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      'conv-1',
      null,
      null,
      {
        channelId: null,
        sendChannelId: 'cfg-support',
      }
    );
    expect(ch.id).toBe('cfg-support');
  });

  it('the AI takes an explicit ai_reply route literally (a same-provider number stays human)', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      route: { config_id: 'cfg-sales' },
      threadChannelId: 'cfg-support',
    });
    expect((await resolveAiReplyChannel(db, 'acct-1', 'conv-1')).id).toBe(
      'cfg-sales'
    );
  });

  it('the AI stays on the thread number when no ai_reply route is set', async () => {
    const db = makeDb({
      configs: [SALES, SUPPORT],
      threadChannelId: 'cfg-support',
    });
    expect((await resolveAiReplyChannel(db, 'acct-1', 'conv-1')).id).toBe(
      'cfg-support'
    );
  });

  it('the AI follows a pin', async () => {
    const db = makeDb({
      configs: [SALES, META],
      route: { config_id: 'cfg-sales' },
      pinnedChannelId: 'cfg-meta',
    });
    expect((await resolveAiReplyChannel(db, 'acct-1', 'conv-1')).id).toBe(
      'cfg-meta'
    );
  });
});

describe('pickChannelForUser / pickByProvider', () => {
  const ch = (id: string, provider: 'whapi' | 'meta', isPrimary = false) =>
    ({ id, provider, isPrimary }) as WhatsAppChannel;
  const a = ch('a', 'whapi', true);
  const b = ch('b', 'whapi');
  const c = ch('c', 'whapi');
  const m = ch('m', 'meta');

  it('keeps the route when the user is on no number', () => {
    expect(pickChannelForUser([a, b], [], a)).toBe(a);
  });
  it('keeps the route when it is one of theirs', () => {
    expect(pickChannelForUser([a, b, c], ['a', 'c'], a)).toBe(a);
  });
  it('otherwise takes their oldest allocated number', () => {
    expect(pickChannelForUser([a, b, c], ['c', 'b'], a)).toBe(b);
  });
  it('pickByProvider is null for a provider that is not connected', () => {
    expect(pickByProvider([a, b], 'meta')).toBeNull();
    expect(pickByProvider([a, b, m], 'meta')).toBe(m);
  });
  it('pickByProvider skips unknown and null preferences', () => {
    expect(pickByProvider([a, b], 'whapi', [null, 'zzz', 'b'])).toBe(b);
  });
});

describe('a disconnected number (stand-in.ts)', () => {
  // The numbers as they were on 2026-12-16: the default Whapi number
  // logged out, with one more Whapi, two OpenWA and one Meta number up.
  const F1: ConfigRow = {
    id: 'f1',
    provider: 'whapi',
    is_primary: true,
    status: 'disconnected',
    created_at: '2026-01-01',
  };
  const F2: ConfigRow = {
    id: 'f2',
    provider: 'whapi',
    is_primary: false,
    created_at: '2026-02-01',
  };
  const F3: ConfigRow = {
    id: 'f3',
    provider: 'openwa',
    is_primary: false,
    created_at: '2026-03-01',
  };
  const F4: ConfigRow = {
    id: 'f4',
    provider: 'openwa',
    is_primary: false,
    created_at: '2026-04-01',
  };
  const ALL = [F1, F2, F3, F4, META];
  /** Everything but F4 and Meta is limited to some people. */
  const OTHERS = ['f1', 'f2', 'f3'].map((config_id) => ({
    config_id,
    user_id: 'someone-else',
  }));
  const target = (
    script: Script,
    opts: Parameters<typeof resolveSendTarget>[3] = {}
  ) =>
    resolveSendTarget(
      makeDb({ configs: ALL, otherAllocations: OTHERS, ...script }),
      'acct-1',
      'inbox',
      { conversationId: 'conv-1', senderUserId: 'user-1', ...opts }
    ).then(({ channel, ongoing }) => ({ id: channel.id, ongoing }));

  describe('a new chat', () => {
    it("starts from another of the person's own numbers", async () => {
      expect(await target({ allocations: ['f1', 'f3'] })).toEqual({
        id: 'f3',
        ongoing: false,
      });
      // Same gateway first.
      expect(await target({ allocations: ['f1', 'f2', 'f3'] })).toEqual({
        id: 'f2',
        ongoing: false,
      });
    });

    it('then from a shared one, never from one the person may not use', async () => {
      expect((await target({ allocations: ['f1'] })).id).toBe('f4');
    });

    it('from a shared phone, not the older Meta number, for a person on none', async () => {
      // The Cloud API refuses a new chat's plain text.
      expect((await target({ configs: [F1, F2, F3, META, F4] })).id).toBe('f4');
    });

    it('goes back to the normal number once that is connected', async () => {
      const up = { configs: [{ ...F1, status: 'connected' }, F2, F3, F4] };
      expect((await target({ ...up, allocations: ['f1', 'f2'] })).id).toBe(
        'f1'
      );
    });

    it('an admin may start from any connected number', async () => {
      const script = { configs: [F1, F2], senderRole: 'admin' };
      expect((await target(script)).id).toBe('f2');
      expect((await target({ ...script, senderRole: 'agent' })).id).toBe('f1');
    });

    it('never from a personal number or, for plain messages, from Meta', async () => {
      const mine = {
        ...F3,
        id: 'own',
        is_personal: true,
        user_id: 'user-1',
      };
      const script = { configs: [F1, mine, META], otherAllocations: [] };
      expect((await target(script)).id).toBe('f1');
      expect((await target(script, { preferredProvider: 'whapi' })).id).toBe(
        'f1'
      );
    });

    it('treats a number that just refused the send as down', async () => {
      const up = { configs: [{ ...F1, status: 'connected' }, F2, F3, F4] };
      expect(
        (
          await target(
            { ...up, allocations: ['f1', 'f2', 'f3'] },
            { downIds: ['f1', 'f2'] }
          )
        ).id
      ).toBe('f3');
    });
  });

  describe('an ongoing chat is never moved', () => {
    const everyNumber = { allocations: ['f1', 'f2', 'f3'] };
    it.each([
      ['a pin', { pinnedChannelId: 'f1' }],
      ['the number the customer wrote to', { lastInboundChannelId: 'f1' }],
      ['the number it was started from', { threadChannelId: 'f1' }],
      [
        'the number its last message left from',
        { sent: [{ channel_id: 'f1' }] },
      ],
      ['a kind of number only', { lastInboundProvider: 'whapi' }],
    ])('%s is kept while down', async (_, script) => {
      expect(await target({ ...everyNumber, ...script })).toEqual({
        id: 'f1',
        ongoing: true,
      });
      expect(
        await target(
          { ...everyNumber, threadChannelId: 'f1', ...script },
          { preferredProvider: 'whapi' }
        )
      ).toEqual({ id: 'f1', ongoing: true });
    });

    it.each(['conversation', 'last sent', 'last inbound'] as const)(
      'nor when its %s could not be read: it is not taken for a new chat',
      async (unread) => {
        await expect(target({ ...everyNumber, unread })).rejects.toMatchObject({
          code: 'channel_lookup_failed',
        });
      }
    );

    it('nor back, once the number it did not start from is connected again', async () => {
      const up = { configs: [{ ...F1, status: 'connected' }, F2, F3, F4] };
      expect(
        await target({ ...up, ...everyNumber, sent: [{ channel_id: 'f3' }] })
      ).toEqual({ id: 'f3', ongoing: true });
    });

    it('a message that never left, or names no number, starts none', async () => {
      const sent = [
        { channel_id: 'f1', status: 'failed' },
        { channel_id: 'f1', sender_type: 'customer' },
        { status: 'sent' },
      ];
      expect(await target({ allocations: ['f1', 'f3'], sent })).toEqual({
        id: 'f3',
        ongoing: false,
      });
    });
  });

  describe('"a phone number" (the Contact screen\'s plain message)', () => {
    const phone = { preferredProvider: 'whapi' as const };
    const up = { configs: [{ ...F1, status: 'connected' }, F2, F3, F4, META] };

    it("is the person's own, also when it is on the other gateway", async () => {
      // 338 chats in 30 days started from the default instead.
      expect(await target({ ...up, allocations: ['f3'] }, phone)).toEqual({
        id: 'f3',
        ongoing: false,
      });
    });

    it('is a shared one for a person on no number', async () => {
      expect((await target(up, phone)).id).toBe('f4');
    });

    it('is the default for an admin on no number', async () => {
      expect((await target({ ...up, senderRole: 'owner' }, phone)).id).toBe(
        'f1'
      );
    });

    it('is the default for somebody who may use none of them', async () => {
      const script = {
        configs: [{ ...F1, status: 'connected' }, F2, META],
        senderRole: 'agent',
      };
      expect((await target(script, phone)).id).toBe('f1');
      // Down, and the other one is a colleague's: never that one.
      expect(
        (await target({ ...script, configs: [F1, F2, META] }, phone)).id
      ).toBe('f1');
    });

    it('skips a disconnected one', async () => {
      expect((await target({ allocations: ['f1', 'f3'] }, phone)).id).toBe(
        'f3'
      );
      // Their only number is down: a shared one, not a colleague's.
      expect((await target({ allocations: ['f1'] }, phone)).id).toBe('f4');
    });

    it("keeps the chat's own phone number, on either gateway", async () => {
      expect(
        await target(
          { ...up, allocations: ['f2'], threadChannelId: 'f3' },
          phone
        )
      ).toEqual({ id: 'f3', ongoing: true });
    });

    it('a template for Meta still goes on Meta', async () => {
      expect(
        (await target({ threadChannelId: 'f3' }, { preferredProvider: 'meta' }))
          .id
      ).toBe('cfg-meta');
    });
  });

  describe('automatic messages', () => {
    const bot = (script: Script, chat: string | null = null) =>
      resolveBotChannel(
        makeDb({ configs: ALL, ...script }),
        'acct-1',
        'automation',
        chat
      ).then((c) => c.id);

    it('outside a chat go out from the number standing in', async () => {
      expect(await bot({})).toBe('f2');
      expect(
        (
          await resolveChannelForSurface(
            makeDb({ configs: ALL }),
            'acct-1',
            'broadcast'
          )
        ).id
      ).toBe('f2');
    });

    it('in a chat on another phone number, from that one, on either gateway', async () => {
      expect(await bot({ threadChannelId: 'f3' }, 'conv-1')).toBe('f3');
      const routed = { ...F1, status: 'connected' };
      expect(
        await bot({ configs: [routed, F3], threadChannelId: 'f3' }, 'conv-1')
      ).toBe('f3');
      const f3 = { ...F3, status: 'disconnected' };
      expect(
        await bot({ configs: [routed, f3], threadChannelId: 'f3' }, 'conv-1')
      ).toBe('f3');
    });

    it('in a chat on the disconnected number, stay on it', async () => {
      expect(await bot({ threadChannelId: 'f1' }, 'conv-1')).toBe('f1');
      expect(await bot({ pinnedChannelId: 'f1' }, 'conv-1')).toBe('f1');
      // A bot's own sends leave no number on the chat.
      expect(await bot({ sent: [{ channel_id: 'f1' }] }, 'conv-1')).toBe('f1');
      expect(await bot({}, 'conv-1')).toBe('f2');
    });

    it('what is routed to Meta never moves to a phone', async () => {
      const meta = { ...META, status: 'disconnected' };
      const script = {
        configs: [F2, F3, meta],
        route: { config_id: 'cfg-meta' },
      };
      expect(await bot(script)).toBe('cfg-meta');
      expect(await bot({ ...script, threadChannelId: 'f3' }, 'conv-1')).toBe(
        'cfg-meta'
      );
    });

    it('an AI answer waits: it is always part of an ongoing chat', async () => {
      const db = () => makeDb({ configs: ALL, route: { config_id: 'f1' } });
      expect((await resolveAiReplyChannel(db(), 'acct-1', 'conv-1')).id).toBe(
        'f1'
      );
      expect(
        (await resolveChannelForSurface(db(), 'acct-1', 'ai_reply')).id
      ).toBe('f1');
    });

    it('a caller can ask for the routed number itself', async () => {
      expect(
        (
          await resolveChannelForSurface(
            makeDb({ configs: ALL }),
            'acct-1',
            'broadcast',
            { standIn: false }
          )
        ).id
      ).toBe('f1');
    });
  });
});

describe('new work the phones share (466)', () => {
  const F = ([id, provider, over]: [string, string, Partial<ConfigRow>?]) => ({
    id,
    provider,
    is_primary: false,
    ...over,
  });
  const F1 = F(['f1', 'whapi', { is_primary: true }]);
  const F2 = F(['f2', 'whapi']);
  const F3 = F(['f3', 'openwa']);
  const F4 = F(['f4', 'openwa']);
  /** Somebody's HR line: a company phone that is not in the list (213). */
  const HR = F(['hr', 'openwa']);
  const OWN = F(['own', 'openwa', { is_personal: true, user_id: 'user-1' }]);
  const down = (row: ConfigRow) => ({ ...row, status: 'disconnected' });
  const base: Script = {
    configs: [F1, F2, F3, F4, HR, OWN, META],
    loads: { f1: 5, f2: 2, f3: 1, f4: 3 },
  };
  const target = (
    script: Script,
    opts: Parameters<typeof resolveSendTarget>[3] = {}
  ) =>
    resolveSendTarget(makeDb({ ...base, ...script }), 'acct-1', 'inbox', {
      conversationId: 'conv-1',
      senderUserId: 'user-1',
      ...opts,
    }).then(({ channel, ongoing }) => ({ id: channel.id, ongoing }));
  const others = (...ids: string[]) =>
    ids.map((config_id) => ({ config_id, user_id: 'someone-else' }));

  describe("a person's new chat", () => {
    it('starts from the one that started the fewest', async () => {
      expect(await target({})).toEqual({ id: 'f3', ongoing: false });
    });

    it('whichever is connected', async () => {
      const configs = [F1, F2, down(F3), F4, META];
      expect((await target({ configs })).id).toBe('f2');
      // The gateway has just said so of one more.
      expect((await target({ configs }, { downIds: ['f2'] })).id).toBe('f4');
    });

    it('of those they may use: their own and the ones open to all', async () => {
      const otherAllocations = others('f2', 'f3');
      expect((await target({ otherAllocations })).id).toBe('f4');
      // Given the default number, they do not start every chat from it.
      expect((await target({ otherAllocations, allocations: ['f1'] })).id).toBe(
        'f4'
      );
      const loads = { f1: 5, f2: 2, f3: 1, f4: 9 };
      expect((await target({ otherAllocations, loads })).id).toBe('f1');
    });

    it('of all of them for an admin', async () => {
      const otherAllocations = others('f2', 'f3');
      expect((await target({ otherAllocations, senderRole: 'admin' })).id).toBe(
        'f3'
      );
    });

    it('never from an HR line, and somebody on one keeps to it', async () => {
      const script = { configs: [F1, HR, META], loads: { f1: 40 } };
      expect((await target(script)).id).toBe('f1');
      expect((await target({ allocations: ['hr'] })).id).toBe('hr');
    });

    it('from the one their screen named, while they may use it', async () => {
      expect((await target({}, { shownId: 'f4' })).id).toBe('f4');
      expect(
        (await target({ otherAllocations: others('f4') }, { shownId: 'f4' })).id
      ).toBe('f3');
    });

    it('"a phone number" (the Contact screen) is the same one', async () => {
      const phone = { preferredProvider: 'whapi' as const };
      expect(await target({}, phone)).toEqual({ id: 'f3', ongoing: false });
      expect((await target({}, { ...phone, shownId: 'f2' })).id).toBe('f2');
      expect(
        (await target({ otherAllocations: others('f2', 'f3') }, phone)).id
      ).toBe('f4');
      expect(
        (
          await target(
            { otherAllocations: others('f2', 'f3'), senderRole: 'owner' },
            phone
          )
        ).id
      ).toBe('f3');
    });

    it('a rule for the chats staff start comes first, on a phone too', async () => {
      const script = { route: { config_id: 'f1' } };
      const phone = { preferredProvider: 'whapi' as const, shownId: 'f3' };
      expect((await target(script)).id).toBe('f1');
      expect((await target(script, phone)).id).toBe('f1');
      // Not theirs to use, or down: another they may use.
      const otherAllocations = others('f1', 'f2');
      expect((await target({ ...script, otherAllocations }, phone)).id).toBe(
        'f3'
      );
      const configs = [down(F1), F2, F3, F4, META];
      expect((await target({ ...script, configs }, phone)).id).toBe('f2');
      // The official number takes no plain message in a new chat.
      expect(
        (await target({ route: { config_id: 'cfg-meta' } }, phone)).id
      ).toBe('f3');
    });
  });

  describe('a number limited to certain people (314)', () => {
    const only = (row: ConfigRow) => ({ ...row, access_restricted: true });
    /** The one that started the fewest is for somebody. */
    const configs = [F1, F2, only(F3), F4, META];
    const bot = (script: Script, chat: string | null = null) =>
      resolveBotChannel(
        makeDb({ ...base, configs, ...script }),
        'acct-1',
        'automation',
        chat
      ).then((c) => c.id);
    const campaign = (script: Script) =>
      resolveSurfaceNumbers(
        makeDb({ ...base, configs, ...script }),
        'acct-1',
        'broadcast'
      ).then(({ channel, shared }) => ({
        from: channel.id,
        phones: shared?.phones.map((c) => c.id),
      }));
    const api = (script: Script, opts = {}) =>
      target({ configs, ...script }, { senderUserId: null, ...opts }).then(
        (t) => t.id
      );

    it('does no work that nobody does by hand', async () => {
      expect(await bot({})).toBe('f2');
      expect(await bot({}, 'conv-1')).toBe('f2');
      expect(await campaign({})).toEqual({
        from: 'f2',
        phones: ['f1', 'f2', 'f4'],
      });
      expect(await api({})).toBe('f2');
      expect(await api({}, { preferredProvider: 'openwa' })).toBe('f2');
    });

    it('takes the new chats of its people, not of the others', async () => {
      expect((await target({ configs })).id).toBe('f2');
      expect((await target({ configs, allocations: ['f3'] })).id).toBe('f3');
      expect((await target({ configs, senderRole: 'admin' })).id).toBe('f3');
    });

    it('takes part like any other where the default number is one too', async () => {
      const script = { configs: [only(F1), F2, only(F3), F4, META] };
      expect(await bot(script)).toBe('f3');
      expect((await campaign(script)).phones).toEqual(['f1', 'f2', 'f3', 'f4']);
    });

    it('stands in when no other is connected, as without sharing', async () => {
      const script = { configs: [down(F1), down(F2), only(F3), down(F4)] };
      expect(await bot(script)).toBe('f3');
      // A campaign leaves staff their part of it.
      expect(await campaign(script)).toEqual({ from: 'f3', phones: ['f3'] });
    });
  });

  describe('a chat there is', () => {
    it.each<[string, Script]>([
      ['the number it is on', { threadChannelId: 'f1' }],
      ['a pin', { pinnedChannelId: 'f1' }],
      ['the number the customer wrote to', { lastInboundChannelId: 'f1' }],
      [
        'the number its last message left from',
        { sent: [{ channel_id: 'f1' }] },
      ],
    ])('stays on %s', async (_name, script) => {
      expect(await target(script)).toEqual({ id: 'f1', ongoing: true });
      expect((await target(script, { shownId: 'f4' })).id).toBe('f1');
      // Down too: the person is asked, it is not moved.
      const configs = [down(F1), F2, F3, F4, META];
      expect((await target({ ...script, configs })).id).toBe('f1');
    });

    it('on the official number: its plain messages keep to one phone', async () => {
      const phone = { preferredProvider: 'whapi' as const };
      const script = {
        threadChannelId: 'cfg-meta',
        sent: [{ channel_id: 'cfg-meta' }, { channel_id: 'f2' }],
      };
      expect((await target(script, phone)).id).toBe('f2');
      // It never went over one, or that one is down.
      expect((await target({ ...script, sent: [] }, phone)).id).toBe('f3');
      const configs = [F1, down(F2), F3, F4, META];
      expect((await target({ ...script, configs }, phone)).id).toBe('f3');
    });
  });

  describe('bots and campaigns', () => {
    const bot = (script: Script, chat: string | null = null) =>
      resolveBotChannel(
        makeDb({ ...base, ...script }),
        'acct-1',
        'automation',
        chat
      ).then((c) => c.id);
    const surface = (script: Script, name = 'broadcast' as const) =>
      resolveSurfaceNumbers(makeDb({ ...base, ...script }), 'acct-1', name);

    it('take the one that started the fewest for a new chat', async () => {
      expect(await bot({})).toBe('f3');
      expect(await bot({}, 'conv-1')).toBe('f3');
      expect((await surface({})).channel.id).toBe('f3');
    });

    it('stay on the number of a chat there is', async () => {
      expect(await bot({ threadChannelId: 'f1' }, 'conv-1')).toBe('f1');
      expect(await bot({ sent: [{ channel_id: 'f2' }] }, 'conv-1')).toBe('f2');
      // On the official number, a flow's next question comes from the phone
      // its last one did.
      const script = {
        threadChannelId: 'cfg-meta',
        sent: [{ channel_id: 'f4' }],
      };
      expect(await bot(script, 'conv-1')).toBe('f4');
      expect(await bot({ ...script, sent: [] }, 'conv-1')).toBe('f3');
    });

    it('a rule of their own is followed to the letter', async () => {
      const route = { config_id: 'f1' };
      expect(await bot({ route })).toBe('f1');
      expect(await surface({ route })).toMatchObject({
        channel: { id: 'f1' },
        shared: null,
      });
      expect(await bot({ route: { config_id: 'cfg-meta' } })).toBe('cfg-meta');
    });

    it('a campaign gets every connected one that takes part', async () => {
      const { shared } = await surface({
        configs: [F1, down(F2), F3, F4, HR, OWN, META],
      });
      expect(shared?.phones.map((c) => c.id)).toEqual(['f1', 'f3', 'f4']);
      expect(shared?.loads.get('f3')).toMatchObject({ recent: 1 });
      // Also for a caller that asks about the routed number itself.
      const db = makeDb({ ...base, configs: [down(F1), F2, F3] });
      expect(
        await resolveSurfaceNumbers(db, 'acct-1', 'broadcast', {
          standIn: false,
        })
      ).toMatchObject({ channel: { id: 'f3' }, shared: { phones: [{}, {}] } });
    });

    it('with one left it still shares that one with staff', async () => {
      const { channel, shared } = await surface({
        configs: [down(F1), F2, down(F3), HR, META],
      });
      expect(channel.id).toBe('f2');
      expect(shared?.phones.map((c) => c.id)).toEqual(['f2']);
      // None: it waits for the number that has to come back.
      expect(
        await surface({ configs: [down(F1), down(F2), META] })
      ).toMatchObject({ channel: { id: 'f1' }, shared: null });
    });

    it('a workspace with one phone has nothing to share', async () => {
      const script = { configs: [F1, HR, META], loads: { f1: 40 } };
      expect(await surface(script)).toMatchObject({
        channel: { id: 'f1' },
        shared: null,
      });
    });

    it('the AI answers in chats there are: from the default number', async () => {
      const db = () => makeDb(base);
      expect(
        (await resolveChannelForSurface(db(), 'acct-1', 'ai_reply')).id
      ).toBe('f1');
      expect((await resolveAiReplyChannel(db(), 'acct-1', 'conv-1')).id).toBe(
        'f1'
      );
    });
  });

  it('the official number as the default keeps its work', async () => {
    const script = {
      configs: [
        { ...META, is_primary: true },
        { ...F1, is_primary: false },
        F2,
      ],
    };
    expect((await target(script)).id).toBe('cfg-meta');
    // But a plain message asked for on a phone is shared.
    expect((await target(script, { preferredProvider: 'whapi' })).id).toBe(
      'f2'
    );
  });

  const unread = (error: { message: string; code?: string }): Script => ({
    loadAnswer: { data: null, error },
  });
  it.each<[string, Script, boolean]>([
    ['the workspace does not share', { loads: undefined }, true],
    ['466 is not applied', unread({ code: 'PGRST202', message: 'no' }), true],
    ['the figures cannot be read', unread({ message: 'timeout' }), false],
  ])(
    'the default number does it all while %s',
    async (_name, script, campaign) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect((await target(script)).id).toBe('f1');
      expect((await target(script, { preferredProvider: 'whapi' })).id).toBe(
        'f1'
      );
      expect((await target(script, { shownId: 'f4' })).id).toBe('f1');
      const surface = (name: 'broadcast' | 'automation') =>
        resolveSurfaceNumbers(makeDb({ ...base, ...script }), 'acct-1', name);
      const alone = { channel: { id: 'f1' }, shared: null };
      expect(await surface('automation')).toMatchObject(alone);
      if (campaign) {
        expect(await surface('broadcast')).toMatchObject(alone);
      } else {
        // A thousand messages from one phone on a guess: it waits.
        await expect(surface('broadcast')).rejects.toMatchObject({
          code: 'channel_lookup_failed',
          status: 500,
        });
      }
      log.mockRestore();
    }
  );
});

describe('surface catalogue', () => {
  it('matches the whatsapp_routes CHECK constraint in migration 046', () => {
    expect([...ROUTING_SURFACES]).toEqual([
      'inbox',
      'broadcast',
      'automation',
      'flow',
      'ai_reply',
      'api',
    ]);
  });

  it('guards unknown surfaces coming off an API body', () => {
    expect(isRoutingSurface('broadcast')).toBe(true);
    expect(isRoutingSurface('telepathy')).toBe(false);
  });
});

describe('describeChannel', () => {
  const mk = (o: Partial<WhatsAppChannel>) => o as WhatsAppChannel;

  it('prefers the operator label', () => {
    expect(
      describeChannel(
        mk({ label: 'Marketing', provider: 'meta', phoneNumberId: 'p' })
      )
    ).toBe('Marketing (Cloud API)');
  });

  it('names an OpenWA number as such, not as Whapi', () => {
    expect(
      describeChannel(
        mk({ label: 'Support', provider: 'openwa', phoneNumberId: 'sess-1' })
      )
    ).toBe('Support (OpenWA)');
  });

  it('falls back to the number, then the gateway id', () => {
    expect(
      describeChannel(
        mk({
          label: null,
          wabaId: '15551234567',
          provider: 'whapi',
          phoneNumberId: 'CHAN-1',
        })
      )
    ).toBe('15551234567 (Whapi)');
    expect(
      describeChannel(
        mk({
          label: null,
          wabaId: null,
          provider: 'whapi',
          phoneNumberId: 'CHAN-1',
        })
      )
    ).toBe('CHAN-1 (Whapi)');
  });
});

describe('newChatProvider', () => {
  const OPENWA: ConfigRow = {
    id: 'cfg-openwa',
    provider: 'openwa',
    is_primary: false,
  };

  it('starts from the primary number when nobody is allocated', async () => {
    const db = makeDb({ configs: [WHAPI, META] });
    await expect(
      newChatProvider(db, 'acct-1', 'inbox', 'user-1')
    ).resolves.toBe('whapi');
  });

  it("starts from the sender's allocated number", async () => {
    const db = makeDb({ configs: [WHAPI, META], allocations: ['cfg-meta'] });
    await expect(
      newChatProvider(db, 'acct-1', 'inbox', 'user-1', 'conv-1')
    ).resolves.toBe('meta');
  });

  it("follows the customer's last inbound number in a chat with history", async () => {
    const exact = makeDb({
      configs: [WHAPI, META, OPENWA],
      lastInboundChannelId: 'cfg-openwa',
      lastInboundProvider: 'openwa',
    });
    await expect(
      newChatProvider(exact, 'acct-1', 'inbox', 'user-1', 'conv-1')
    ).resolves.toBe('openwa');
    // An older row names only its provider.
    const byProvider = makeDb({
      configs: [WHAPI, META],
      lastInboundProvider: 'meta',
    });
    await expect(
      newChatProvider(byProvider, 'acct-1', 'inbox', 'user-1', 'conv-1')
    ).resolves.toBe('meta');
    // Without the conversation the history is not consulted.
    await expect(
      newChatProvider(byProvider, 'acct-1', 'inbox', 'user-1')
    ).resolves.toBe('whapi');
  });

  it('is null with nothing connected or a failed read', async () => {
    await expect(
      newChatProvider(makeDb({ configs: [] }), 'acct-1', 'inbox', 'user-1')
    ).resolves.toBeNull();
    await expect(
      newChatProvider(
        makeDb({ configError: { message: 'boom' } }),
        'acct-1',
        'inbox',
        'user-1'
      )
    ).resolves.toBeNull();
  });
});

describe('personal numbers (migration 190)', () => {
  const MINE: ConfigRow = {
    id: 'cfg-mine',
    provider: 'openwa',
    is_primary: false,
    is_personal: true,
    user_id: 'user-9',
    created_at: '2020-01-01',
  };
  const COMPANY: ConfigRow = {
    id: 'cfg-co',
    provider: 'openwa',
    is_primary: false,
    created_at: '2026-01-01',
  };

  it('loads the owner and never makes one the primary', async () => {
    const db = makeDb({ configs: [MINE, COMPANY] });
    const channels = await loadChannels(db, 'acct-1');
    const mine = channels.find((c) => c.id === 'cfg-mine')!;
    expect(mine.isPersonal).toBe(true);
    expect(mine.personalUserId).toBe('user-9');
    expect(primaryChannel(channels)?.id).toBe('cfg-co');
    expect(primaryChannel(channels.filter((c) => c.isPersonal))).toBeNull();
  });

  it('ignores a route pointing at a personal number', async () => {
    const db = makeDb({
      configs: [MINE, COMPANY],
      route: { config_id: 'cfg-mine' },
    });
    expect(
      (await resolveChannelForSurface(db, 'acct-1', 'automation')).id
    ).toBe('cfg-co');
  });

  it('a bot never answers from a personal pin or thread number', async () => {
    const pinned = makeDb({
      configs: [MINE, COMPANY],
      pinnedChannelId: 'cfg-mine',
    });
    expect(
      (await resolveBotChannel(pinned, 'acct-1', 'flow', 'conv-1')).id
    ).toBe('cfg-co');
    const thread = makeDb({
      configs: [MINE, COMPANY],
      threadChannelId: 'cfg-mine',
    });
    expect(
      (await resolveBotChannel(thread, 'acct-1', 'flow', 'conv-1')).id
    ).toBe('cfg-co');
    expect((await resolveAiReplyChannel(pinned, 'acct-1', 'conv-1')).id).toBe(
      'cfg-co'
    );
    expect((await resolveAiReplyChannel(thread, 'acct-1', 'conv-1')).id).toBe(
      'cfg-co'
    );
  });

  it('is never a provider fallback, only an explicit pick', async () => {
    const db = makeDb({ configs: [MINE] });
    const channels = await loadChannels(db, 'acct-1');
    expect(pickByProvider(channels, 'openwa')).toBeNull();
    expect(pickByProvider(channels, 'openwa', ['cfg-mine'])?.id).toBe(
      'cfg-mine'
    );
    expect(await resolveChannelByProvider(db, 'acct-1', 'openwa')).toBeNull();
  });

  it("is not a 'shared' number an unallocated agent's new chat starts from", async () => {
    const db = makeDb({
      configs: [
        MINE,
        COMPANY,
        { id: 'cfg-team', provider: 'whapi', is_primary: true },
      ],
      otherAllocations: [{ config_id: 'cfg-team', user_id: 'user-2' }],
    });
    const ch = await resolveSendChannel(
      db,
      'acct-1',
      'inbox',
      null,
      null,
      'user-1'
    );
    expect(ch.id).toBe('cfg-co');
  });

  describe('following the customer onto a personal number', () => {
    const CO_PRIMARY: ConfigRow = { ...COMPANY, is_primary: true };

    it('the public API (no sender) falls through to a company number', async () => {
      const db = makeDb({
        configs: [MINE, CO_PRIMARY],
        lastInboundProvider: 'openwa',
        lastInboundChannelId: 'cfg-mine',
      });
      const ch = await resolveSendChannel(
        db,
        'acct-1',
        'api',
        'conv-1',
        null,
        null
      );
      expect(ch.id).toBe('cfg-co');
    });

    it('a human sender in a company chat never follows onto it either (191)', async () => {
      const db = makeDb({
        configs: [MINE, CO_PRIMARY],
        lastInboundProvider: 'openwa',
        lastInboundChannelId: 'cfg-mine',
      });
      const ch = await resolveSendChannel(
        db,
        'acct-1',
        'inbox',
        'conv-1',
        null,
        'user-9'
      );
      expect(ch.id).toBe('cfg-co');
    });
  });

  describe('personal chats (migration 191)', () => {
    const CO_PRIMARY: ConfigRow = { ...COMPANY, is_primary: true };
    const OTHER: ConfigRow = {
      ...MINE,
      id: 'cfg-other',
      user_id: 'user-2',
    };
    const personalChat = {
      channelId: 'cfg-mine',
      sendChannelId: null,
      personalOwnerId: 'user-9',
    };

    it("goes out on the owner's number, whatever the surface or provider", async () => {
      const db = makeDb({ configs: [OTHER, CO_PRIMARY, MINE] });
      for (const [surface, provider] of [
        ['inbox', null],
        ['api', 'meta'],
        ['automation', 'whapi'],
      ] as const) {
        const ch = await resolveSendChannel(
          db,
          'acct-1',
          surface,
          'conv-1',
          provider,
          'user-2',
          personalChat
        );
        expect(ch.id).toBe('cfg-mine');
      }
    });

    it("refuses when the owner's number is not connected", async () => {
      const db = makeDb({ configs: [OTHER, CO_PRIMARY] });
      await expect(
        resolveSendChannel(
          db,
          'acct-1',
          'inbox',
          'conv-1',
          null,
          'user-9',
          personalChat
        )
      ).rejects.toMatchObject({
        name: 'ChannelError',
        code: 'personal_number_disconnected',
        status: 409,
      });
    });

    it('reads the owner off the conversation when nothing is preloaded', async () => {
      const db = makeDb({
        configs: [CO_PRIMARY, MINE],
        personalOwnerId: 'user-9',
      });
      const ch = await resolveSendChannel(db, 'acct-1', 'inbox', 'conv-1');
      expect(ch.id).toBe('cfg-mine');
    });

    it('a company chat never resolves a personal number: pin, reply or start', async () => {
      const pinned = makeDb({
        configs: [MINE, CO_PRIMARY],
        pinnedChannelId: 'cfg-mine',
      });
      expect(
        (
          await resolveSendChannel(
            pinned,
            'acct-1',
            'inbox',
            'conv-1',
            null,
            'user-9'
          )
        ).id
      ).toBe('cfg-co');
      const started = makeDb({
        configs: [MINE, CO_PRIMARY],
        threadChannelId: 'cfg-mine',
      });
      expect(
        (
          await resolveSendChannel(
            started,
            'acct-1',
            'inbox',
            'conv-1',
            null,
            'user-9'
          )
        ).id
      ).toBe('cfg-co');
      const fresh = makeDb({
        configs: [{ ...MINE, is_primary: false }, COMPANY],
      });
      expect(
        (
          await resolveSendChannel(
            fresh,
            'acct-1',
            'inbox',
            null,
            null,
            'user-9'
          )
        ).id
      ).toBe('cfg-co');
      expect(await newChatProvider(fresh, 'acct-1', 'inbox', 'user-9')).toBe(
        'openwa'
      );
    });

    it('a bot or the AI never resolves a number for a personal chat', async () => {
      const db = makeDb({
        configs: [MINE, CO_PRIMARY],
        personalOwnerId: 'user-9',
      });
      await expect(
        resolveBotChannel(db, 'acct-1', 'flow', 'conv-1')
      ).rejects.toMatchObject({ code: 'personal_chat', status: 409 });
      await expect(
        resolveAiReplyChannel(db, 'acct-1', 'conv-1')
      ).rejects.toMatchObject({ code: 'personal_chat', status: 409 });
    });
  });
});
