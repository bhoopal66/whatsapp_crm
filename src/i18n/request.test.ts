import { createFormatter, createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
}));
// The server entry hands the function back; the client one this
// environment resolves to refuses to.
vi.mock('next-intl/server', () => ({
  getRequestConfig: (load: unknown) => load,
}));

import load from './request';

const config = () =>
  (
    load as unknown as () => Promise<{
      locale: string;
      timeZone?: string;
      messages: Record<string, unknown>;
    }>
  )();

describe('the zone next-intl writes times in', () => {
  // With none named it is the server's, UTC in production: an SLA due at
  // 7:27 AM in Dubai was shown as 3:27 AM on Agent work.
  const DUE = new Date('2026-12-16T03:27:00Z');

  it('is the workspace zone, not the server one', async () => {
    const { locale, timeZone } = await config();
    expect(timeZone).toBe('Asia/Dubai');
    const format = createFormatter({ locale, timeZone });
    expect(format.dateTime(DUE, { timeStyle: 'short' })).toMatch(/^7:27\sAM$/);
  });

  it('also inside a message', async () => {
    const { locale, timeZone, messages } = await config();
    const t = createTranslator({
      locale,
      timeZone,
      messages: messages as { AgentWork: Record<string, unknown> },
      namespace: 'AgentWork',
    }) as unknown as (key: string, values: object) => string;
    expect(t('action.createTaskDue', { title: 'Call', due: DUE })).toMatch(
      /due Dec 16, 2026 7:27\sAM$/
    );
  });
});
