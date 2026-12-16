import type { ReactNode } from 'react';
import { ErrorBoundaryHandler } from 'next/dist/client/components/error-boundary';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// No DOM here, so the button's handler is taken off its props.
const buttons = vi.hoisted(() => [] as (() => void)[]);
vi.mock('@/components/ui/button', () => ({
  buttonVariants: () => '',
  Button: (props: { onClick: () => void; children: ReactNode }) => {
    buttons.push(props.onClick);
    return props.children;
  },
}));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/browser-reports/send', () => ({ reportClientError: () => {} }));

import DashboardError from './(dashboard)/error';
import RootError from './error';
import GlobalError from './global-error';

// Next's own boundary hands the screen its props: when Next renamed
// `unstable_retry`, a test that passed the old name itself still passed.
describe.each([
  ['dashboard', DashboardError],
  ['root', RootError],
  ['global', GlobalError],
])('"Try again" on the %s error screen', (_name, Screen) => {
  it('fetches the page again and leaves the error', () => {
    buttons.length = 0;
    const boundary = new ErrorBoundaryHandler({
      pathname: '/inbox',
      errorComponent: Screen as never,
    });
    const refresh = vi.fn();
    const setState = vi.fn();
    Object.assign(boundary, { context: { refresh }, setState });
    boundary.state = {
      error: { thrownValue: new TypeError('x') },
      previousPathname: '/inbox',
    };

    renderToStaticMarkup(boundary.render());
    expect(buttons).toHaveLength(1);
    buttons[0]();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(setState).toHaveBeenCalledWith({ error: null });
  });
});
