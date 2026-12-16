import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  put: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  clicks: [] as Array<(() => void) | undefined>,
}));
vi.mock('@/lib/inbox/switch-send-channel', () => ({
  putConversationSendChannel: h.put,
}));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/hooks/use-whatsapp-numbers', () => ({ useNumberWriter: vi.fn() }));
// The real one renders into a portal, which the server renderer skips.
vi.mock('@/components/ui/dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  return {
    Dialog: Pass,
    DialogContent: Pass,
    DialogDescription: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
  };
});
vi.mock('@/components/ui/button', () => ({
  Button: (p: { children?: React.ReactNode; onClick?: () => void }) => {
    h.clicks.push(p.onClick);
    return <button>{p.children}</button>;
  },
}));

import type { AccountNumber } from '@/hooks/use-whatsapp-numbers';
import en from '../../../messages/en.json';
import {
  NumberDownBanner,
  SwitchNumberDialog,
  type SwitchQuestion,
} from './switch-number-dialog';

const num = (id: string, phone: string): AccountNumber => ({
  id,
  provider: 'openwa',
  label: id,
  waba_id: phone,
  phone_number_id: `pn-${id}`,
  is_primary: false,
  status: 'connected',
  is_personal: false,
  user_id: null,
  access_restricted: false,
});
const question: SwitchQuestion<string> = {
  conversationId: 'chat',
  downName: 'Sales',
  numbers: [num('Support', '971500000002'), num('Office', '971500000003')],
  refused: ['sales'],
  resend: 'the message',
};
const html = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider
      locale="en"
      messages={en as unknown as AbstractIntlMessages}
    >
      {node}
    </NextIntlClientProvider>
  ).replaceAll('&#x27;', "'");

const onNotNow = vi.fn();
const onSwitched = vi.fn();
const show = (q: SwitchQuestion<string>) =>
  html(
    <SwitchNumberDialog
      question={q}
      onNotNow={onNotNow}
      onSwitched={onSwitched}
    />
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.clicks.length = 0;
});

describe('SwitchNumberDialog', () => {
  it('asks about the refused message, the best number chosen', () => {
    const out = show(question);
    expect(out).toContain('Sales is disconnected');
    expect(out).toContain('Your message was not sent.');
    expect(out).toContain('Support · +971500000002');
    expect(out).toContain('Office · +971500000003');
    expect(out).toContain('Switch and send');
    expect(out.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(out.indexOf('aria-checked="true"')).toBeLessThan(
      out.indexOf('Support ·')
    );
  });

  it('says nothing about a message when there is none', () => {
    const out = show({ ...question, resend: null });
    expect(out).toContain("Messages in this chat can't go out from it.");
    expect(out).toContain('Switch number');
    expect(out).not.toContain('was not sent');
  });

  it('switches nothing until the confirm button is pressed', async () => {
    h.put.mockResolvedValue({ ok: true });
    show(question);
    const [notNow, confirm] = h.clicks;
    notNow?.();
    expect(onNotNow).toHaveBeenCalledOnce();
    expect(h.put).not.toHaveBeenCalled();

    confirm?.();
    expect(onSwitched).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(onSwitched).toHaveBeenCalledWith(question, question.numbers[0])
    );
    expect(h.put).toHaveBeenCalledExactlyOnceWith('chat', 'Support');
    expect(h.success).toHaveBeenCalledWith(
      'This chat now sends from Support · +971500000002'
    );
  });

  it('stays open and goes no further when the switch is refused', async () => {
    h.put.mockResolvedValueOnce({ ok: false, error: 'Not your number' });
    show(question);
    h.clicks[1]?.();
    await vi.waitFor(() =>
      expect(h.error).toHaveBeenCalledWith('Not your number')
    );
    h.put.mockResolvedValueOnce({ ok: false, error: null });
    h.clicks[1]?.();
    await vi.waitFor(() =>
      expect(h.error).toHaveBeenCalledWith("Couldn't switch the sending number")
    );
    expect(onSwitched).not.toHaveBeenCalled();
    expect(onNotNow).not.toHaveBeenCalled();
  });
});

describe('NumberDownBanner', () => {
  it('offers another number only when there is one', () => {
    const sales = num('Sales', '971500000001');
    const offered = html(
      <NumberDownBanner number={sales} onUseAnother={() => {}} />
    );
    expect(offered).toContain(
      "Sales is disconnected, so messages in this chat can't go out from it."
    );
    expect(offered).toContain('Use another number');

    const alone = html(<NumberDownBanner number={sales} onUseAnother={null} />);
    expect(alone).toContain('An admin must re-pair it');
    expect(alone).not.toContain('Use another number');
  });
});
