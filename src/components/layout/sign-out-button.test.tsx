import type { ReactElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

// Sign out sits beside the gear: a slip must not end the session. No DOM
// here, so React's one state is stood in for and a click can be followed.
let asking: unknown;
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (init: unknown) => [
    (asking ??= init),
    (next: unknown) => void (asking = next),
  ],
}));
const auth = vi.hoisted(() => ({ signOut: vi.fn(), signingOut: false }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => auth }));
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('@/components/ui-ext/confirm-dialog', () => ({ ConfirmDialog: 'p' }));

import { SignOutButton } from './sign-out-button';

const onAsk = vi.fn();
const show = () => {
  const { children } = (
    SignOutButton({ onAsk }) as ReactElement<{
      children: [
        ReactElement<{ onClick: () => void; disabled: boolean }>,
        ReactElement<{
          open: boolean;
          onConfirm: () => void;
          onOpenChange: (open: boolean) => void;
        }>,
      ];
    }>
  ).props;
  return { icon: children[0].props, question: children[1].props };
};

beforeEach(() => {
  asking = undefined;
  auth.signingOut = false;
  auth.signOut.mockReset();
  onAsk.mockReset();
});

it('asks first, and closes the phone drawer to do so', () => {
  expect(show().question.open).toBe(false);
  show().icon.onClick();
  expect(show().question.open).toBe(true);
  expect(onAsk).toHaveBeenCalledTimes(1);
  expect(auth.signOut).not.toHaveBeenCalled();
});

it('signs out once it is confirmed', () => {
  show().icon.onClick();
  show().question.onConfirm();
  expect(auth.signOut).toHaveBeenCalledTimes(1);
  expect(show().question.open).toBe(false);
});

it('stays signed in when the answer is no', () => {
  show().icon.onClick();
  show().question.onOpenChange(false);
  expect(show().question.open).toBe(false);
  expect(auth.signOut).not.toHaveBeenCalled();
});

it('cannot be pressed again while it signs out', () => {
  expect(show().icon.disabled).toBe(false);
  auth.signingOut = true;
  expect(show().icon.disabled).toBe(true);
});
