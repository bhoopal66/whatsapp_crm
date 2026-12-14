import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({
  useTranslations: () => (k: string) => k,
  useLocale: () => 'en',
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/meetings/use-workspace-members', () => ({
  useWorkspaceMembers: () => ({
    members: [],
    nameOf: (id: string) => (id === 'u-maker' ? 'Maker Name' : null),
  }),
}));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import type { FindingView } from '@/lib/change-checks/view';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { ChangeChecksStrip, formatDay } from './change-checks-strip';

const finding = (over: Partial<FindingView> = {}): FindingView => ({
  id: 'f-1',
  checkKey: 'case_stage_docs_missing',
  status: 'open',
  makerUserId: 'u-maker',
  checkerUserId: 'u-lead',
  createdAt: '2026-12-13T10:00:00Z',
  resolvedAt: null,
  dismissedBy: null,
  toStage: 'Approved',
  docKeys: ['eid'],
  docCount: 1,
  taskCount: null,
  docKey: null,
  expiresOn: null,
  passedAt: null,
  viaAgent: false,
  canDismiss: true,
  ...over,
});
const json = (status: number, body: unknown) => ({
  ok: status < 300,
  status,
  json: async () => body,
});
const strip = () => ChangeChecksStrip({ caseId: 'c-1' });
const buttons = (el: Parameters<typeof findElements>[0]) =>
  findElements(el, (e) => e.type === Button);
const text = (el: Parameters<typeof findElements>[0]) =>
  JSON.stringify(el, (k, v) => (k === '_owner' ? undefined : v));

/** fetch answering the strip's reads; records every call. */
function serve(answer: { open: FindingView[]; closed: FindingView[] }) {
  const calls: Array<[string, string]> = [];
  let current = answer;
  const f = vi.fn(async (url: string, init?: { method?: string }) => {
    calls.push([init?.method ?? 'GET', url]);
    if (url.endsWith('/documents'))
      return json(200, { items: [{ docKey: 'eid', label: 'Emirates ID' }] });
    if (url.endsWith('/dismiss')) return json(200, { finding: {} });
    return json(200, current);
  });
  vi.stubGlobal('fetch', f);
  return {
    calls,
    set: (next: typeof answer) => {
      current = next;
    },
  };
}

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe('ChangeChecksStrip', () => {
  it('renders nothing for a case with no findings, and reads no checklist', async () => {
    const s = serve({ open: [], closed: [] });
    render(strip);
    await settle();
    expect(render(strip)).toBeNull();
    expect(s.calls).toEqual([['GET', '/api/cases/c-1/change-checks']]);
  });

  it('renders nothing when the read fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(500, null))
    );
    render(strip);
    await settle();
    expect(render(strip)).toBeNull();
  });

  it('shows an open finding with the maker, the checklist label and Dismiss', async () => {
    serve({ open: [finding()], closed: [] });
    render(strip);
    await settle();
    await settle();
    const out = render(strip);
    const words = text(out);
    expect(words).toContain('settings.checks.case_stage_docs_missing.label');
    expect(words).toContain('strip.problem.case_stage_docs_missing');
    expect(buttons(out).map((b) => b.props.children)).toEqual([
      'strip.dismiss',
    ]);
  });

  it('shows no Dismiss when the caller may not dismiss', async () => {
    serve({ open: [finding({ canDismiss: false })], closed: [] });
    render(strip);
    await settle();
    expect(buttons(render(strip))).toHaveLength(0);
  });

  it('Dismiss posts to the route and reads the strip again', async () => {
    const s = serve({ open: [finding()], closed: [] });
    render(strip);
    await settle();
    await settle();
    s.set({ open: [], closed: [] });
    const [dismiss] = buttons(render(strip));
    (dismiss.props.onClick as () => void)();
    await settle();
    render(strip);
    await settle();
    expect(s.calls).toContainEqual([
      'POST',
      '/api/cases/c-1/change-checks/f-1/dismiss',
    ]);
    expect(
      s.calls.filter(([, u]) => u === '/api/cases/c-1/change-checks')
    ).toHaveLength(2);
  });

  it('a refused dismiss says so', async () => {
    serve({ open: [finding()], closed: [] });
    render(strip);
    await settle();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(403, { error: 'no' }))
    );
    const [dismiss] = buttons(render(strip));
    (dismiss.props.onClick as () => void)();
    await settle();
    expect(toast.error).toHaveBeenCalledWith('strip.dismissRefused');
  });

  it('keeps closed findings behind a toggle, with no Dismiss', async () => {
    serve({
      open: [],
      closed: [
        finding({
          id: 'f-2',
          status: 'dismissed',
          resolvedAt: '2026-12-13T12:00:00Z',
          dismissedBy: 'u-maker',
          canDismiss: true,
        }),
      ],
    });
    render(strip);
    await settle();
    await settle();
    let out = render(strip);
    expect(text(out)).not.toContain('strip.dismissedBy');
    const [toggle] = buttons(out);
    expect(toggle.props['aria-expanded']).toBe(false);
    (toggle.props.onClick as () => void)();
    out = render(strip);
    expect(text(out)).toContain('strip.dismissedBy');
    expect(buttons(out)).toHaveLength(1);
  });
});

describe('formatDay', () => {
  it('shows a date-only value as that calendar day west of UTC too', () => {
    const tz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      expect(formatDay('en', '2026-11-01')).toBe('Nov 1, 2026');
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it('is a dash for nothing or a value that is not a date', () => {
    expect(formatDay('en', null)).toBe('—');
    expect(formatDay('en', 'soon')).toBe('—');
  });
});
