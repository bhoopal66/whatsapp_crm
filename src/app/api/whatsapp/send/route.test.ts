import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Tests for the `contact_id` send path (issue #296): sending an approved
// template to a single contact from the Contact detail view. The route must
// find-or-create the contact's conversation server-side, then run the normal
// send + persistence path — no inbound message required to bootstrap a thread.
// ---------------------------------------------------------------------------

// Records of what the route wrote, so we can assert the right rows landed.
const conversationInserts: Array<Record<string, unknown>> = [];
const messageInserts: Array<Record<string, unknown>> = [];

// Toggles for the per-test scenario.
let existingConversation: Record<string, unknown> | null = null;
let contactRow: Record<string, unknown> | null = null;
// The caller's role, as `requireRole` reads it off the profile. Sending
// requires 'agent'; 'viewer' must be refused before anything reaches Meta.
let callerRole: string = 'admin';
// The caller's department (migration 192); HR templates follow it.
let callerDepartment: string = 'sales';
// Extra whatsapp_config rows (e.g. a personal number) listed after the
// company Whapi channel; empty = the single company channel.
let extraConfigRows: Array<Record<string, unknown>> = [];
// A conversation created during the request becomes retrievable by id —
// the shared send core re-loads the conversation (with its contact) from
// just the id, so the mock must model insert-then-select-by-id.
let createdConversation: Record<string, unknown> | null = null;
// Set to make the `messages` insert fail after the gateway accepted.
let messageInsertError: { message: string } | null = null;

const CONTACT = {
  id: 'contact-1',
  account_id: 'acct-1',
  phone: '+15551234567',
};

const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en_US',
  body_text: 'Hi {{1}}, your order {{2}} is on its way.',
  created_at: '2026-01-01T00:00:00Z',
};

// Chainable Supabase mock. A fresh builder per `.from()` call tracks whether
// `.insert()` ran so the terminal resolves to the inserted row for creates
// and the canned select row otherwise.
function makeSupabaseMock() {
  function builder(table: string) {
    let didInsert = false;

    const selectResult = () => {
      switch (table) {
        case 'profiles':
          return {
            data: {
              account_id: 'acct-1',
              account_role: callerRole,
              department: callerDepartment,
            },
            error: null,
          };
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null };
        case 'contacts':
          return { data: contactRow, error: null };
        case 'conversations':
          // Once created this request, a by-id reload returns it (with
          // its contact); otherwise fall back to the canned existing row.
          return {
            data: createdConversation ?? existingConversation,
            error: null,
          };
        case 'whatsapp_config':
          // A LIST since migration 046 — an account can hold both a
          // Whapi channel and a Meta number, and `channels.ts` reads
          // them all and picks. Here there is only the Whapi one, so
          // every surface resolves to it exactly as before.
          return {
            data: [
              {
                id: 'cfg-1',
                account_id: 'acct-1',
                provider: 'whapi',
                label: 'Support',
                phone_number_id: 'PNID-1',
                waba_id: null,
                access_token: 'enc-token',
                app_secret: null,
                is_primary: true,
                mirror_inbound_media: true,
                status: 'connected',
              },
              ...extraConfigRows,
            ],
            error: null,
          };
        case 'message_templates':
          // resolveTemplateRow awaits the builder directly (select+eq,
          // no .single()), so this comes back through `then` as a list.
          // Under Whapi the row IS the message, so the send path 404s
          // without one.
          return {
            data: [
              TEMPLATE_ROW,
              {
                ...TEMPLATE_ROW,
                id: 'tpl-teammate',
                body_text: 'The teammate wrote this',
                // Sorts behind TEMPLATE_ROW: only its id can choose it.
                status: 'PAUSED',
                created_at: '2020-01-01T00:00:00Z',
              },
            ],
            error: null,
          };
        default:
          return { data: null, error: null };
      }
    };

    const insertResult = () => {
      switch (table) {
        case 'conversations':
          return {
            data: {
              id: 'conv-new',
              account_id: 'acct-1',
              contact_id: 'contact-1',
              contact: CONTACT,
            },
            error: null,
          };
        case 'messages':
          return messageInsertError
            ? { data: null, error: messageInsertError }
            : { data: { id: 'msg-1' }, error: null };
        default:
          return { data: null, error: null };
      }
    };

    const terminal = () =>
      Promise.resolve(didInsert ? insertResult() : selectResult());

    const b: Record<string, unknown> = {};
    const chain = () => b;
    for (const m of [
      'select',
      'eq',
      'neq',
      'not',
      'in',
      'order',
      'limit',
      'update',
      'delete',
      'is',
    ]) {
      b[m] = vi.fn(chain);
    }
    b.insert = vi.fn((payload: Record<string, unknown>) => {
      didInsert = true;
      if (table === 'conversations') {
        conversationInserts.push(payload);
        createdConversation = {
          id: 'conv-new',
          account_id: 'acct-1',
          contact_id: 'contact-1',
          contact: CONTACT,
        };
      }
      if (table === 'messages') messageInserts.push(payload);
      return b;
    });
    b.single = vi.fn(terminal);
    b.maybeSingle = vi.fn(terminal);
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve(
        didInsert
          ? insertResult()
          : table === 'profiles'
            ? // The caller's profile is read as a list: one row per
              // workspace since migration 083.
              {
                data: [(selectResult() as { data: unknown }).data],
                error: null,
              }
            : selectResult()
      );
    return b;
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
    },
    from: vi.fn((table: string) => builder(table)),
    // Yes before the gateway call (323); every other RPC is not mocked.
    rpc: vi.fn(
      async (fn: string): Promise<{ data: unknown; error: unknown }> =>
        fn === 'message_send_allowed'
          ? { data: true, error: null }
          : { data: null, error: { code: 'PGRST202', message: fn } }
    ),
  };
}

let supabaseMock = makeSupabaseMock();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      // The server records the send (323), into the same tables.
      if (table !== 'flow_runs') return supabaseMock.from(table);
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ['update', 'eq', 'select']) b[m] = vi.fn(chain);
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: null, error: null });
      return b;
    },
  }),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
  isLegacyFormat: vi.fn(() => false),
}));

// Reminder suggestions run in after(): collect the callbacks, run them
// after the response, and stand the suggester in with a spy.
const reminder = vi.hoisted(() => ({
  suggest: vi.fn(async () => ({ status: 'off' })),
  afterCallbacks: [] as Array<() => Promise<unknown> | unknown>,
}));
vi.mock('next/server', async () => {
  const actual =
    await vi.importActual<typeof import('next/server')>('next/server');
  return {
    ...actual,
    after: (cb: () => Promise<unknown> | unknown) => {
      reminder.afterCallbacks.push(cb);
    },
  };
});
vi.mock('@/lib/reminders/suggest', () => ({
  suggestReminderForMessage: reminder.suggest,
}));

const { sendTemplateMessage, sendTextMessage, sendMediaMessage } = vi.hoisted(
  () => ({
    sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid-1' })),
    sendTextMessage: vi.fn(async () => ({ messageId: 'wamid-text' })),
    sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid-media' })),
  })
);
vi.mock('@/lib/whatsapp/whapi-api', async (importOriginal) => ({
  // The real error class: a failed send is judged by `instanceof`.
  ...(await importOriginal<Record<string, unknown>>()),
  sendTemplateMessage,
  sendTextMessage,
  sendMediaMessage,
  // A refused 401/403 probes the number; never let that reach Whapi.
  getChannelInfo: vi.fn(async () => {
    throw new Error('no probe in tests');
  }),
}));

import { POST } from './route';
import { OpenWAError } from '@/lib/whatsapp/openwa-api';
import { WhapiError } from '@/lib/whatsapp/whapi-api';

function personalRow(ownerId: string): Record<string, unknown> {
  return {
    id: 'cfg-personal',
    account_id: 'acct-1',
    user_id: ownerId,
    provider: 'whapi',
    label: 'Mine',
    phone_number_id: 'PNID-P',
    waba_id: null,
    access_token: 'enc-token',
    app_secret: null,
    is_primary: false,
    mirror_inbound_media: true,
    status: 'connected',
    is_personal: true,
  };
}

function postContactTemplate(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact_id: 'contact-1',
        message_type: 'template',
        template_name: 'order_update',
        template_language: 'en_US',
        template_message_params: { body: ['Acme', '#1234'] },
        template_params: ['Acme', '#1234'],
        ...overrides,
      }),
    })
  );
}

describe('POST /api/whatsapp/send — contact_id template path', () => {
  beforeEach(() => {
    conversationInserts.length = 0;
    messageInserts.length = 0;
    existingConversation = null;
    createdConversation = null;
    contactRow = CONTACT;
    callerRole = 'admin';
    extraConfigRows = [];
    supabaseMock = makeSupabaseMock();
    sendTemplateMessage.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a conversation for a contact with none, then sends the template', async () => {
    const res = await postContactTemplate();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.whatsapp_message_id).toBe('wamid-1');
    // The customer page's toast opens the chat with it.
    expect(json.conversation_id).toBe('conv-new');

    // A conversation was created for this contact, assigned to the
    // agent who opened it — an outbound chat is never Unassigned.
    expect(conversationInserts).toHaveLength(1);
    expect(conversationInserts[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
      user_id: 'user-1',
      assigned_agent_id: 'user-1',
    });

    // The template was sent to the contact's number.
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    const args = (sendTemplateMessage.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    // Whapi wants bare digits — a leading '+' fails its `to` pattern.
    expect(args.to).toBe('15551234567');
    // The resolved local row is the message under Whapi; there is no
    // remote template name to address.
    expect((args.template as { name: string }).name).toBe('order_update');

    // The outbound message was persisted under the new conversation.
    expect(messageInserts).toHaveLength(1);
    expect(messageInserts[0]).toMatchObject({
      conversation_id: 'conv-new',
      content_type: 'template',
      template_name: 'order_update',
      sender_type: 'agent',
    });
  });

  it('sends the row that was picked, of two with the same name', async () => {
    const sent = () =>
      (
        sendTemplateMessage.mock.calls.at(-1) as unknown as [
          { template: { id: string } },
        ]
      )[0].template.id;
    expect(
      (await postContactTemplate({ template_id: 'tpl-teammate' })).status
    ).toBe(200);
    expect(sent()).toBe('tpl-teammate');
    await postContactTemplate({ template_id: 7 });
    expect(sent()).not.toBe('tpl-teammate');
  });

  it('personal: true answers 409 no_personal_number without a personal number', async () => {
    const res = await postContactTemplate({ personal: true });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('no_personal_number');
    expect(conversationInserts).toHaveLength(0);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('personal: true ignores someone else’s personal number', async () => {
    extraConfigRows = [personalRow('other-user')];
    const res = await postContactTemplate({ personal: true });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('no_personal_number');
  });

  it('personal: true creates the caller’s personal chat on their own number', async () => {
    extraConfigRows = [personalRow('user-1')];
    await postContactTemplate({ personal: true });
    expect(conversationInserts).toHaveLength(1);
    expect(conversationInserts[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
      user_id: 'user-1',
      assigned_agent_id: 'user-1',
      personal_owner_id: 'user-1',
      channel_id: 'cfg-personal',
    });
  });

  it('reuses an existing conversation instead of creating a duplicate', async () => {
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    };

    const res = await postContactTemplate();
    expect(res.status).toBe(200);

    expect(conversationInserts).toHaveLength(0);
    expect(messageInserts[0]).toMatchObject({
      conversation_id: 'conv-existing',
    });
  });

  it("leaves an existing conversation's assignee alone", async () => {
    // Reassignment is the admin's / team leader's call. Writing to a
    // contact whose thread already belongs to someone must not quietly
    // take it back — the reuse path creates nothing, so there is no
    // insert to carry an assignment.
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      assigned_agent_id: 'someone-else',
      contact: CONTACT,
    };

    const res = await postContactTemplate();

    expect(res.status).toBe(200);
    expect(conversationInserts).toHaveLength(0);
  });

  it('404s when the contact is not in the caller account', async () => {
    contactRow = null;

    const res = await postContactTemplate();
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.error).toMatch(/contact not found/i);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('400s on an unknown provider before touching the conversation', async () => {
    const res = await postContactTemplate({ provider: 'twilio' });
    expect(res.status).toBe(400);
    expect(conversationInserts).toHaveLength(0);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('accepts a provider pin and falls back when that number is not connected', async () => {
    // The Contact detail view pins templates to Meta; this account only
    // has the Whapi channel, so the send still goes out on it.
    const res = await postContactTemplate({ provider: 'meta' });
    expect(res.status).toBe(200);
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
  });

  it('starts a chat from the number the screen named, not the one whose turn came since', async () => {
    extraConfigRows = [
      { ...personalRow('user-1'), id: 'cfg-2', is_personal: false },
    ];
    const from = async (body: Record<string, unknown>) => {
      supabaseMock = makeSupabaseMock();
      supabaseMock.rpc.mockImplementation(async (fn: string) => ({
        data:
          fn === 'wa_number_load'
            ? {
                on: true,
                numbers: [
                  { id: 'cfg-1', today: 4, limit: 50, recent: 4 },
                  { id: 'cfg-2', today: 3, limit: 50, recent: 3 },
                ],
              }
            : true,
        error: null,
      }));
      messageInserts.length = 0;
      createdConversation = null;
      expect((await postContactTemplate(body)).status).toBe(200);
      return messageInserts[0].channel_id;
    };
    expect(await from({})).toBe('cfg-2');
    expect(await from({ start_channel_id: 'cfg-1' })).toBe('cfg-1');
    expect(await from({ start_channel_id: 7 })).toBe('cfg-2');
  });

  it('400s when neither conversation_id nor contact_id is provided', async () => {
    const res = await POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_type: 'template', template_name: 'x' }),
      })
    );
    expect(res.status).toBe(400);
  });
});

describe('POST /api/whatsapp/send — role enforcement', () => {
  beforeEach(() => {
    conversationInserts.length = 0;
    messageInserts.length = 0;
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    };
    createdConversation = null;
    contactRow = CONTACT;
    callerRole = 'admin';
    supabaseMock = makeSupabaseMock();
    sendTemplateMessage.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a viewer with 403 and never reaches Meta', async () => {
    // A viewer is read-only (`canSendMessages`). The route used to resolve
    // account_id straight off the profile with no role check: RLS blocked
    // the message INSERT, but the send core calls Meta first, so the
    // customer still received a real WhatsApp message that RLS could not
    // un-send. The gate has to come before any outbound call.
    callerRole = 'viewer';

    const res = await postContactTemplate();

    expect(res.status).toBe(403);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(messageInserts).toHaveLength(0);
  });

  it('allows an agent through', async () => {
    callerRole = 'agent';

    const res = await postContactTemplate();

    expect(res.status).toBe(200);
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/whatsapp/send — HR templates', () => {
  beforeEach(() => {
    conversationInserts.length = 0;
    messageInserts.length = 0;
    existingConversation = null;
    createdConversation = null;
    contactRow = CONTACT;
    callerRole = 'agent';
    callerDepartment = 'sales';
    extraConfigRows = [];
    supabaseMock = makeSupabaseMock();
    sendTemplateMessage.mockClear();
  });

  afterEach(() => {
    callerDepartment = 'sales';
    vi.clearAllMocks();
  });

  it('refuses an hr_ template for a sales agent, before opening a chat or sending', async () => {
    const res = await postContactTemplate({ template_name: 'HR_offer' });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'This template is for the HR team only.',
      code: 'hr_template',
      retryable: false,
    });
    expect(conversationInserts).toHaveLength(0);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(messageInserts).toHaveLength(0);
  });

  it('lets an HR agent past the guard', async () => {
    callerDepartment = 'hr';

    const res = await postContactTemplate({ template_name: 'hr_offer' });

    expect(res.status).toBe(200);
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
  });

  it('lets an admin outside HR past the guard', async () => {
    callerRole = 'admin';

    const res = await postContactTemplate({ template_name: 'hr_offer' });

    expect(res.status).toBe(200);
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
  });

  it('refuses any other template for an HR agent: HR staff send only hr_ ones', async () => {
    callerDepartment = 'hr';

    const res = await postContactTemplate();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'HR staff can send only HR templates.',
      code: 'hr_template',
      retryable: false,
    });
    expect(conversationInserts).toHaveLength(0);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('leaves other templates to a sales agent alone', async () => {
    const res = await postContactTemplate();

    expect(res.status).toBe(200);
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/whatsapp/send — failure answers', () => {
  // The inbox offers Retry only when `retryable` is true. A send that
  // may already have reached the customer must say false, or Retry
  // delivers it twice.
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    conversationInserts.length = 0;
    messageInserts.length = 0;
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    };
    createdConversation = null;
    contactRow = CONTACT;
    callerRole = 'agent';
    messageInsertError = null;
    supabaseMock = makeSupabaseMock();
    sendTemplateMessage.mockClear();
    log = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    messageInsertError = null;
    log.mockRestore();
    vi.clearAllMocks();
  });

  it('marks a gateway refusal retryable: nothing went out', async () => {
    sendTemplateMessage.mockRejectedValueOnce(
      new WhapiError('Recipient not on WhatsApp', 400)
    );

    const res = await postContactTemplate();

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Recipient not on WhatsApp',
      code: 'whatsapp_error',
      retryable: true,
    });
  });

  it('names the number written to when it has no WhatsApp', async () => {
    sendTemplateMessage.mockRejectedValueOnce(
      new OpenWAError(
        'WhatsApp could not resolve the recipient 971500000001@c.us. Either the number is not on WhatsApp, or …',
        400
      )
    );

    const res = await postContactTemplate();

    expect(await res.json()).toEqual({
      error:
        'The number you are writing to does not seem to be on WhatsApp. Check it, or call the person.',
      code: 'whatsapp_error',
      retryable: true,
      not_on_whatsapp: CONTACT.phone.replace(/\D/g, ''),
    });
  });

  it('names the chat and its number when that number is down', async () => {
    // Nothing is switched here: the screen asks the person.
    existingConversation = { ...existingConversation, channel_id: 'cfg-1' };
    sendTemplateMessage.mockRejectedValueOnce(
      new WhapiError('subscription lapsed', 402)
    );

    const res = await postContactTemplate();

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      code: 'whatsapp_error',
      retryable: true,
      down_channel_id: 'cfg-1',
      conversation_id: 'conv-existing',
    });
  });

  it.each([
    ['a timeout', new WhapiError('Whapi request failed: timeout', 503)],
    [
      'an accepted send with no id back',
      new WhapiError(
        'Whapi accepted the template message but returned no message id.',
        502
      ),
    ],
  ])('marks %s not retryable: it may have gone out', async (_, thrown) => {
    sendTemplateMessage.mockRejectedValueOnce(thrown);

    const res = await postContactTemplate();
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json).toMatchObject({ code: 'whatsapp_error', retryable: false });
    expect(json.error).toBe('WhatsApp gave no clear answer.');
  });

  it('marks db_error not retryable: the message was sent', async () => {
    messageInsertError = { message: 'permission denied' };

    const res = await postContactTemplate();

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      code: 'db_error',
      retryable: false,
    });
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
  });

  it('marks a validation failure retryable, with its code', async () => {
    const res = await postContactTemplate({ template_name: '' });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'bad_request',
      retryable: true,
    });
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });
});

describe('POST /api/whatsapp/send — missed-call draft origin', () => {
  // Plan 015 §7.4: the missed-call WhatsApp draft goes out through the
  // consent register. The customer page checks it when it offers the
  // draft; the send must check it again, because the draft can sit in
  // the composer (or the tab's storage) while the customer is marked.
  const DNC = { ...CONTACT, do_not_contact_at: '2026-10-12T09:00:00Z' };
  const OPTED_OUT = { ...CONTACT, opted_out_at: '2026-10-12T09:00:00Z' };

  function useContact(contact: Record<string, unknown>) {
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact,
    };
  }

  function postText(overrides: Record<string, unknown> = {}) {
    return POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: 'conv-existing',
          message_type: 'text',
          content_text: 'Hi Khalid, sorry we missed your call',
          ...overrides,
        }),
      })
    );
  }

  beforeEach(() => {
    conversationInserts.length = 0;
    messageInserts.length = 0;
    createdConversation = null;
    contactRow = CONTACT;
    callerRole = 'agent';
    messageInsertError = null;
    supabaseMock = makeSupabaseMock();
    sendTextMessage.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['do-not-contact', DNC, 'do_not_contact'],
    ['opted out', OPTED_OUT, 'opted_out'],
  ])(
    'refuses the draft to a %s customer with 409 before the gateway',
    async (_, contact, code) => {
      useContact(contact);

      const res = await postText({ origin: 'missed_call_draft' });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code, retryable: true });
      expect(sendTextMessage).not.toHaveBeenCalled();
      expect(messageInserts).toHaveLength(0);
    }
  );

  it('sends the draft to a customer the register allows', async () => {
    useContact(CONTACT);

    const res = await postText({ origin: 'missed_call_draft' });

    expect(res.status).toBe(200);
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('leaves an ordinary typed reply to the same customer alone', async () => {
    useContact(DNC);

    const res = await postText();

    expect(res.status).toBe(200);
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('400s on an unknown origin before anything is sent', async () => {
    useContact(CONTACT);

    const res = await postText({ origin: 'campaign' });

    expect(res.status).toBe(400);
    expect(sendTextMessage).not.toHaveBeenCalled();
  });
});

describe('POST /api/whatsapp/send — reminder suggestions', () => {
  beforeEach(() => {
    conversationInserts.length = 0;
    messageInserts.length = 0;
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    };
    createdConversation = null;
    contactRow = CONTACT;
    callerRole = 'agent';
    extraConfigRows = [];
    messageInsertError = null;
    supabaseMock = makeSupabaseMock();
    reminder.suggest.mockClear();
    reminder.afterCallbacks.length = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function runAfter() {
    for (const cb of reminder.afterCallbacks.splice(0)) await cb();
  }

  function post(body: Record<string, unknown>) {
    return POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  }

  it('schedules one agent-side suggestion for a text send', async () => {
    const res = await post({
      conversation_id: 'conv-existing',
      message_type: 'text',
      content_text: 'I will call you tomorrow at 5',
    });
    expect(res.status).toBe(200);
    // Nothing runs until after the response.
    expect(reminder.suggest).not.toHaveBeenCalled();
    await runAfter();
    expect(reminder.suggest).toHaveBeenCalledTimes(1);
    expect(reminder.suggest).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-existing',
        messageId: 'msg-1',
        text: 'I will call you tomorrow at 5',
        side: 'agent',
      })
    );
  });

  it('schedules none for a template send', async () => {
    const res = await postContactTemplate({
      contact_id: undefined,
      conversation_id: 'conv-existing',
    });
    expect(res.status).toBe(200);
    await runAfter();
    expect(reminder.suggest).not.toHaveBeenCalled();
  });

  it('schedules none for a media send', async () => {
    const res = await post({
      conversation_id: 'conv-existing',
      message_type: 'image',
      media_url: 'https://example.com/a.png',
      content_text: 'see you tomorrow',
    });
    expect(res.status).toBe(200);
    expect(sendMediaMessage).toHaveBeenCalledTimes(1);
    await runAfter();
    expect(reminder.suggest).not.toHaveBeenCalled();
  });

  it('schedules none for a personal-number send', async () => {
    extraConfigRows = [personalRow('user-1')];
    const res = await post({
      contact_id: 'contact-1',
      personal: true,
      message_type: 'text',
      content_text: 'call you tomorrow',
    });
    expect(res.status).toBe(200);
    await runAfter();
    expect(reminder.suggest).not.toHaveBeenCalled();
  });

  it('schedules none when the send fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    sendTextMessage.mockRejectedValueOnce(
      new WhapiError('Recipient not on WhatsApp', 400)
    );
    const res = await post({
      conversation_id: 'conv-existing',
      message_type: 'text',
      content_text: 'call you tomorrow',
    });
    expect(res.status).toBe(502);
    await runAfter();
    expect(reminder.suggest).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
