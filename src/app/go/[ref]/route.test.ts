import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  account: vi.fn(),
  path: vi.fn(),
}));
vi.mock('@/lib/auth/account', () => ({ getCurrentAccount: m.account }));
vi.mock('@/lib/cases/chat-link', () => ({ caseChatPath: m.path }));

import { GET } from './route';

/** Next's redirect() throws; the address is in the error's digest. */
const open = async (ref = '26-482') => {
  const err = await GET(new Request(`http://x/go/${ref}`), {
    params: Promise.resolve({ ref }),
  }).then(
    () => null,
    (e: { digest?: string }) => e
  );
  const [kind, , to, status] = String(err?.digest).split(';');
  return { kind, to, status };
};

beforeEach(() => {
  vi.clearAllMocks();
  m.account.mockResolvedValue({ supabase: 'mine', accountId: 'a1' });
});

it('sends a person to what their own reads found', async () => {
  m.path.mockResolvedValue('/inbox?c=1');
  expect(await open()).toEqual({
    kind: 'NEXT_REDIRECT',
    to: '/inbox?c=1',
    // Not kept by a browser: the case may get a group tomorrow.
    status: '307',
  });
  expect(m.path).toHaveBeenCalledWith('mine', 'a1', '26-482');
});

it('opens the case list when there is nothing for them, or it could not be read', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.path.mockResolvedValueOnce(null);
  expect((await open()).to).toBe('/cases');
  m.path.mockRejectedValueOnce(new Error('down'));
  expect((await open()).to).toBe('/cases');
  m.account.mockRejectedValueOnce(new Error('signed out'));
  expect((await open()).to).toBe('/cases');
});
