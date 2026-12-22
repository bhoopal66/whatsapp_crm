import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccountNumber } from '@/hooks/use-whatsapp-numbers';
import type { ConversationListItem } from '@/lib/inbox/conversations';

// Staff could not find the way to change the sending number: it was a
// bare phone icon in a narrow thread. These pin that the control says
// what it is at every width, and what the menu offers to whom.

const h = vi.hoisted(() => ({
  role: 'agent' as string,
  numbers: null as unknown[] | null,
  allocations: [] as unknown[],
  pick: null as ((value: string) => void) | null,
}));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: { id: 'me' }, accountRole: h.role }),
}));
vi.mock('@/hooks/use-whatsapp-numbers', () => ({
  useAccountNumbers: () => h.numbers,
  useAllNumberAllocations: () => h.allocations,
}));
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));
// The real ones need an open menu around them.
vi.mock('@/components/ui/dropdown-menu', () => {
  type P = { children?: React.ReactNode };
  const Pass = ({ children }: P) => <div>{children}</div>;
  return {
    DropdownMenu: Pass,
    DropdownMenuContent: () => null,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuTrigger: (p: React.ComponentProps<'button'>) => (
      <button className={p.className} aria-label={p['aria-label']}>
        {p.children}
      </button>
    ),
    DropdownMenuRadioGroup: (
      p: P & { value: string; onValueChange: (value: string) => void }
    ) => {
      h.pick = p.onValueChange;
      return <div data-value={p.value}>{p.children}</div>;
    },
    DropdownMenuRadioItem: (p: P & { value: string; disabled?: boolean }) => (
      <div data-option={p.value} data-off={p.disabled ? 'yes' : 'no'}>
        {p.children}
      </div>
    ),
  };
});

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import { SenderMenu, ThreadChannelSwitcher } from './thread-channel-switcher';

const num = (
  id: string,
  extra: Partial<AccountNumber> = {}
): AccountNumber => ({
  id,
  provider: 'openwa',
  label: id,
  waba_id: null,
  phone_number_id: `pn-${id}`,
  is_primary: false,
  status: 'connected',
  is_personal: false,
  user_id: null,
  access_restricted: false,
  ...extra,
});
const SALES = num('Sales', { waba_id: '971500000001' });
const OFFICE = num('Office', { waba_id: '971500000002' });
const html = (node: React.ReactNode, locale = 'en', messages: unknown = en) =>
  renderToStaticMarkup(
    <NextIntlClientProvider
      locale={locale}
      messages={messages as AbstractIntlMessages}
    >
      {node}
    </NextIntlClientProvider>
  );
const bar = (
  chat: Partial<ConversationListItem> = {},
  props: { locked?: boolean } = {}
) => (
  <ThreadChannelSwitcher
    conversation={
      {
        id: 'chat',
        channel_id: 'Sales',
        send_channel_id: null,
        ...chat,
      } as ConversationListItem
    }
    {...props}
  />
);

beforeEach(() => {
  h.role = 'agent';
  h.numbers = [SALES, OFFICE];
  h.allocations = [];
});

describe('the "Sending from" bar', () => {
  it.each([
    ['en', en, 'Sending from', 'Change'],
    ['ar', ar, 'الإرسال من', 'تغيير'],
    ['ko', ko, '발신 번호', '변경'],
  ])('names itself and its button in words (%s)', (locale, m, from, change) => {
    const out = html(bar(), locale, m);
    expect(out).toContain(`>${from}</span>`);
    expect(out).toContain('Sales · +971500000001');
    // The short word is there while the long one is folded, and the
    // caption and the number are never folded at any width.
    expect(out).toContain(`<span class="@md/thread:hidden">${change}</span>`);
    expect(out).toMatch(
      new RegExp(`<span class="[^"]*shrink-0">${from}</span>`)
    );
    expect(out).not.toMatch(new RegExp(`class="[^"]*hidden[^"]*">${from}<`));
    expect(out).not.toMatch(/<bdi class="[^"]*hidden/);
  });

  it('says Automatic only while nobody chose a number', () => {
    expect(html(bar())).toContain('>Automatic</span>');
    const chosen = html(bar({ send_channel_id: 'Office' }));
    expect(chosen).toContain('Office · +971500000002');
    expect(chosen).not.toContain('Automatic');
  });

  it('shows a viewer the number without a button', () => {
    h.role = 'viewer';
    const out = html(bar());
    expect(out).toContain('Sales · +971500000001');
    expect(out).not.toContain('<button');
    expect(out).not.toContain('Change');
  });

  it('is absent with one number, and for a shared chat', () => {
    expect(html(bar({}, { locked: true }))).toBe('');
    h.numbers = [SALES];
    expect(html(bar())).toBe('');
  });
});

describe('the number menu', () => {
  const menu = (p: Partial<React.ComponentProps<typeof SenderMenu>>) =>
    html(
      <SenderMenu
        options={[SALES, OFFICE]}
        pin={null}
        pinned={undefined}
        home={SALES}
        onChoose={vi.fn()}
        {...p}
      />
    );

  it('offers Automatic first, then each number with its phone', () => {
    const out = menu({});
    expect(out).toContain('data-value="automatic"');
    expect(
      [...out.matchAll(/data-option="([^"]+)"/g)].map((m) => m[1])
    ).toEqual(['automatic', 'Sales', 'Office']);
    expect(out).toContain('+971500000002');
    expect(out).not.toContain('no other number');
  });

  it('marks a disconnected number and still lets it be chosen', () => {
    const out = menu({
      options: [SALES, { ...OFFICE, status: 'disconnected' }],
    });
    expect(out.match(/Disconnected/g)).toHaveLength(1);
    expect(out.match(/Free text at any time/g)).toHaveLength(1);
    expect(out).not.toContain('data-off="yes"');
  });

  it('hands back the number picked, and null for Automatic', () => {
    const onChoose = vi.fn();
    menu({ onChoose });
    h.pick?.('Office');
    h.pick?.('automatic');
    expect(onChoose.mock.calls).toEqual([['Office'], [null]]);
  });

  it('tells a person with one number where another comes from', () => {
    expect(menu({ options: [SALES] })).toContain('no other number');
    expect(menu({ options: [] })).toContain('no other number');
  });

  it('shows a number chosen by somebody else, not for picking', () => {
    const down = { ...OFFICE, status: 'disconnected' };
    for (const pinned of [OFFICE, down]) {
      const out = menu({ options: [SALES], pin: 'Office', pinned });
      expect(out).toContain('data-option="Office" data-off="yes"');
      expect(out).toContain('data-value="Office"');
      expect(out).toContain('Someone else chose this number');
    }
  });
});
