import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';
import { MetaError } from '@/lib/whatsapp/meta-api';
import { OpenWAError } from '@/lib/whatsapp/openwa-api';
import { WhapiError } from '@/lib/whatsapp/whapi-api';

import { staffAlertVars } from './render';
import {
  sendStaffAlert,
  staffAlertError,
  type StaffAlertSendDeps,
  type StaffAlertSendRequest,
  type StaffAlertTemplate,
} from './send';

const ACC = 'acc-1';
const PHONE = '971501234567';

function channel(over: Partial<WhatsAppChannel> = {}): WhatsAppChannel {
  return {
    id: 'ch-1',
    accountId: ACC,
    provider: 'whapi',
    label: 'Sales',
    phoneNumberId: 'pn',
    wabaId: null,
    accessToken: 'tok',
    appSecret: null,
    isPrimary: true,
    mirrorInboundMedia: false,
    status: 'connected',
    isPersonal: false,
    personalUserId: null,
    ...over,
  };
}

const template = {
  id: 'tpl-1',
  account_id: ACC,
  user_id: 'u',
  name: 'staff_warning',
  category: 'Utility',
  status: 'APPROVED',
  body_text: 'Hello {{1}}, {{2}} calls so far.',
  created_at: '',
} as StaffAlertTemplate;

const vars = staffAlertVars({
  fullName: 'Sara Ali',
  observed: 0,
  rule: {
    name: 'Calls',
    min_count: 1,
    check_time: '10:30',
    count_from: '00:00',
  },
  localDate: '2026-12-11',
});

function setup(over: Partial<StaffAlertSendRequest> = {}, blocked = false) {
  const deps = {
    admin: {} as SupabaseClient,
    sendText: vi
      .fn()
      .mockResolvedValue({ messageId: 'wa-1', provider: 'whapi' }),
    sendTemplate: vi
      .fn()
      .mockResolvedValue({ messageId: 'wa-2', provider: 'meta' }),
    checkAutoStartAllowed: vi.fn().mockResolvedValue({ blocked }),
  } satisfies StaffAlertSendDeps;
  const req: StaffAlertSendRequest = {
    accountId: ACC,
    channel: channel(),
    template: null,
    phone: PHONE,
    messageText: 'Hi {first_name}, {count} calls',
    templateParams: [],
    vars,
    idempotencyKey: 'staff-alert:s1',
    ...over,
  };
  return { deps, req, run: () => sendStaffAlert(deps, req) };
}

describe('sendStaffAlert — before any send', () => {
  it('no channel → failed no_channel', async () => {
    const { run, deps } = setup({ channel: null });
    expect(await run()).toEqual({
      outcome: 'failed',
      text: null,
      error: 'no_channel',
    });
    expect(deps.sendText).not.toHaveBeenCalled();
  });

  it('another account or a personal number → failed channel_unusable', async () => {
    const refused = {
      outcome: 'failed',
      text: null,
      error: 'channel_unusable',
    };
    expect(
      await setup({ channel: channel({ accountId: 'other' }) }).run()
    ).toEqual(refused);
    expect(
      await setup({ channel: channel({ isPersonal: true }) }).run()
    ).toEqual(refused);
  });

  it('not connected → failed number_disconnected', async () => {
    expect(
      await setup({ channel: channel({ status: 'disconnected' }) }).run()
    ).toEqual({
      outcome: 'failed',
      text: null,
      error: 'number_disconnected',
    });
  });

  it('Meta without an approved Utility template of the account → failed template_missing', async () => {
    const meta = channel({ provider: 'meta' });
    for (const t of [null, { ...template, account_id: 'other' }]) {
      const { run, deps } = setup({ channel: meta, template: t });
      expect(await run()).toEqual({
        outcome: 'failed',
        text: null,
        error: 'template_missing',
      });
      expect(deps.sendTemplate).not.toHaveBeenCalled();
    }
    for (const t of [
      { ...template, status: 'PENDING' as const },
      { ...template, category: 'Marketing' as const },
    ]) {
      const { run, deps } = setup({ channel: meta, template: t });
      expect(await run()).toEqual({
        outcome: 'failed',
        text: null,
        error:
          'template_missing: The template must be an approved Utility template.',
      });
      expect(deps.sendTemplate).not.toHaveBeenCalled();
    }
  });

  it('Meta: a template whose header or link button needs its own value → failed template_missing naming why', async () => {
    const meta = channel({ provider: 'meta' });
    for (const [t, why] of [
      [
        { ...template, header_type: 'text', header_content: 'For {{1}}' },
        /header needs a value/,
      ],
      [{ ...template, header_type: 'document' }, /header needs a value/],
      [
        {
          ...template,
          buttons: [{ type: 'URL', text: 'Open', url: 'https://x.test/{{1}}' }],
        },
        /link button/,
      ],
    ] as [StaffAlertTemplate, RegExp][]) {
      const { run, deps } = setup({
        channel: meta,
        template: t,
        templateParams: ['first_name', 'count'],
      });
      const o = await run();
      expect(o).toMatchObject({ outcome: 'failed', text: null });
      expect('error' in o && o.error).toMatch(/^template_missing: /);
      expect('error' in o && o.error).toMatch(why);
      expect(deps.sendTemplate).not.toHaveBeenCalled();
    }
  });

  it('linked device: the guard blocks → skipped number_daily_limit, nothing sent', async () => {
    const { run, deps } = setup({}, true);
    expect(await run()).toEqual({
      outcome: 'skipped',
      text: null,
      error: 'number_daily_limit',
    });
    expect(deps.checkAutoStartAllowed).toHaveBeenCalledWith(
      deps.admin,
      ACC,
      null,
      expect.objectContaining({ id: 'ch-1' })
    );
    expect(deps.sendText).not.toHaveBeenCalled();
  });

  it('Meta never asks the guard', async () => {
    const { run, deps } = setup({
      channel: channel({ provider: 'meta' }),
      template,
      templateParams: ['first_name', 'count'],
    });
    await run();
    expect(deps.checkAutoStartAllowed).not.toHaveBeenCalled();
  });
});

describe('sendStaffAlert — sending', () => {
  it('linked device: sends the rendered text to the stored digits', async () => {
    const { run, deps } = setup({ channel: channel({ provider: 'openwa' }) });
    expect(await run()).toEqual({
      outcome: 'sent',
      text: 'Hi Sara, 0 calls',
      messageId: 'wa-1',
    });
    expect(deps.checkAutoStartAllowed).toHaveBeenCalledTimes(1);
    expect(deps.sendText).toHaveBeenCalledWith({
      channel: expect.objectContaining({ provider: 'openwa' }),
      to: PHONE,
      text: 'Hi Sara, 0 calls',
      idempotencyKey: 'staff-alert:s1',
    });
  });

  it('Meta: sends the template with its values; text is the rendered body', async () => {
    const { run, deps } = setup({
      channel: channel({ provider: 'meta' }),
      template,
      templateParams: ['first_name', 'count'],
    });
    expect(await run()).toEqual({
      outcome: 'sent',
      text: 'Hello Sara, 0 calls so far.',
      messageId: 'wa-2',
    });
    expect(deps.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: PHONE,
        template,
        bodyParams: ['Sara', '0'],
      })
    );
  });
});

describe('sendStaffAlert — failure classification', () => {
  async function failWith(
    err: unknown,
    provider: 'whapi' | 'openwa' | 'meta' = 'whapi'
  ) {
    const { req, deps } = setup(
      provider === 'meta'
        ? {
            channel: channel({ provider }),
            template,
            templateParams: ['first_name', 'count'],
          }
        : { channel: channel({ provider }) }
    );
    deps.sendText.mockRejectedValue(err);
    deps.sendTemplate.mockRejectedValue(err);
    return sendStaffAlert(deps, req);
  }

  it('an OpenWA gateway 503 → retry (the retry reuses the idempotency key)', async () => {
    const o = await failWith(
      new OpenWAError('Service unavailable', 503),
      'openwa'
    );
    expect(o).toMatchObject({ outcome: 'retry', text: 'Hi Sara, 0 calls' });
    expect('error' in o && o.error).toMatch(/^gateway_unavailable: /);
  });

  it('a Whapi gateway 503 → failed uncertain: it may have gone out', async () => {
    const o = await failWith(new WhapiError('Service unavailable', 503));
    expect(o).toMatchObject({ outcome: 'failed', text: 'Hi Sara, 0 calls' });
    expect('error' in o && o.error).toMatch(/^uncertain: /);
  });

  it('pacing or a rate limit → retry gateway_refused (the log names the refusal)', async () => {
    const pacing = new OpenWAError('paced', 429, {
      code: 'SEND_PACING_LIMITED',
    });
    const refusedRetry = {
      outcome: 'retry',
      error: expect.stringMatching(/^gateway_refused: /),
    };
    expect(await failWith(pacing, 'openwa')).toMatchObject(refusedRetry);
    expect(
      await failWith(new MetaError('throttled', 400, 80007), 'meta')
    ).toMatchObject(refusedRetry);
    expect(await failWith(new WhapiError('Too many', 429))).toMatchObject(
      refusedRetry
    );
  });

  it('any other definite refusal → failed gateway_refused', async () => {
    const o = await failWith(
      new MetaError('not on WhatsApp', 400, 131026),
      'meta'
    );
    expect(o).toMatchObject({
      outcome: 'failed',
      text: 'Hello Sara, 0 calls so far.',
    });
    expect('error' in o && o.error).toMatch(/^gateway_refused: /);
    expect(await failWith(new WhapiError('logged out', 401))).toMatchObject({
      outcome: 'failed',
      error: expect.stringMatching(/^gateway_refused: /),
    });
  });

  it('logs what the gateway answered, which the row no longer says', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const o = await failWith(new WhapiError(`no send to ${PHONE}`, 403, 7));
    expect('error' in o && o.error).not.toMatch(/403|no send to/);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      '[staff-alerts] whapi did not send from number ch-1:',
      { status: 403, code: 7, message: 'no send to [number]' }
    );
    log.mockRestore();
  });

  it('an unclear answer → failed uncertain, never retried', async () => {
    const timeout = Object.assign(new WhapiError('Request timed out', 503), {
      cause: new Error('aborted'),
    });
    for (const err of [
      timeout,
      new MetaError('timeout', 504),
      new WhapiError('no id', 502),
      new Error('socket hang up'),
      new SyntaxError('bad json'),
    ]) {
      const o = await failWith(err);
      expect(o.outcome).toBe('failed');
      expect('error' in o && o.error).toMatch(/^uncertain: /);
    }
  });

  it('the error never carries a link, token or the phone number, and stays short', async () => {
    const msg = `failed for ${PHONE} at https://gate.example/messages?token=abc Bearer sk_live_1 ${'a'.repeat(40)} ${'x '.repeat(400)}`;
    const o = await failWith(new Error(msg));
    const error = 'error' in o ? o.error : '';
    expect(error.length).toBeLessThanOrEqual(300);
    expect(error).not.toContain(PHONE);
    expect(error).not.toContain('https://');
    expect(error).not.toContain('sk_live_1');
    expect(error).not.toContain('a'.repeat(40));
  });
});

describe('staffAlertError', () => {
  it('is the bare code without detail, and masks other long digit runs', () => {
    expect(staffAlertError('uncertain', null, PHONE)).toBe('uncertain');
    expect(
      staffAlertError('uncertain', 'to +44 7700 900123 failed', PHONE)
    ).toBe('uncertain: to [number] failed');
  });
});
