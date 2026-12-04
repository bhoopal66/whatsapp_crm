import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

// The Overview's Jev line (design 8.7): what it reads, what it says, and
// that Turn off sends the switch off with the target unchanged.
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({
  useTranslations: () => (k: string, v?: Record<string, unknown>) =>
    v ? `${k}:${JSON.stringify(v)}` : k,
  useLocale: () => 'en',
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
const api = vi.hoisted(
  () =>
    new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
      get: (o, k: string) => (o[k] ??= vi.fn()),
    })
);
vi.mock('./desk-api', () => ({ deskApi: api }));

import { Button } from '@/components/ui/button';
import type { JudgeSettings } from '@/lib/desk/judge';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import {
  JevOverviewLine,
  strongPermille,
  useJevOverview,
  type JevOverview,
} from './jev-overview-line';

const ok = (data: unknown) => ({ ok: true, data });
const no = () => ({ ok: false, status: 403, code: 'NOT_ALLOWED', error: 'e' });

const SETTINGS: JudgeSettings = {
  enabled: true,
  strongTarget: 0.98,
  banks: [
    { bankCode: 'RAK', mode: 'on' },
    { bankCode: 'ENBD', mode: 'on' },
    { bankCode: 'CBD', mode: 'shadow' },
    { bankCode: 'FAB', mode: 'off' },
  ],
  thresholds: [],
};
const NAMES: Record<string, string> = { RAK: 'RAKBANK', ENBD: 'ENBD' };
const nameOf = (code: string) => NAMES[code] ?? code;

/** The visible text of an element tree, as the mocked t() writes it. */
function text(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean')
    return '';
  if (typeof node === 'string' || typeof node === 'number') return `${node}`;
  if (Array.isArray(node)) return node.map(text).join('');
  if (typeof node === 'object' && 'props' in node)
    return text((node.props as { children?: ReactNode }).children);
  return '';
}

function line(over: Partial<JevOverview> = {}, canTurnOff = false) {
  return render(() =>
    JevOverviewLine({
      settings: SETTINGS,
      strong: undefined,
      busy: false,
      turnOff: vi.fn(),
      ...over,
      nameOf,
      canTurnOff,
    })
  );
}

const withClass = (node: ReactNode, cls: string) =>
  findElements(
    node,
    (el) => typeof el.props.className === 'string' && el.props.className === cls
  );

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
});

describe('useJevOverview', () => {
  it('reads the settings and sums the Strong rows of the last 7 days', async () => {
    api.judge.mockResolvedValue(ok(SETTINGS));
    api.judgePrecision.mockResolvedValue(
      ok({
        since: '2026-11-25T00:00:00.000Z',
        rows: [
          {
            questionId: 'J1',
            bankCode: 'RAK',
            band: 'strong',
            decided: 50,
            correct: 49,
          },
          {
            questionId: 'J2',
            bankCode: null,
            band: 'strong',
            decided: 20,
            correct: 20,
          },
          {
            questionId: 'J2',
            bankCode: null,
            band: 'possible',
            decided: 30,
            correct: 10,
          },
        ],
      })
    );
    render(() => useJevOverview());
    await settle();
    const r = render(() => useJevOverview());
    expect(r.settings).toEqual(SETTINGS);
    expect(r.strong).toEqual({ decided: 70, correct: 69 });
    expect(api.judge).toHaveBeenCalledTimes(1);
    expect(api.judgePrecision).toHaveBeenCalledTimes(1);
  });

  it('leaves what it could not read unread', async () => {
    api.judge.mockResolvedValue(no());
    api.judgePrecision.mockResolvedValue(no());
    render(() => useJevOverview());
    await settle();
    const r = render(() => useJevOverview());
    expect(r.settings).toBeNull();
    expect(r.strong).toBeUndefined();
  });

  it('turns Jev off with the target unchanged, and says so', async () => {
    api.judge.mockResolvedValue(ok(SETTINGS));
    api.judgePrecision.mockResolvedValue(ok({ since: '', rows: [] }));
    api.setJudge.mockResolvedValue(ok({ ...SETTINGS, enabled: false }));
    render(() => useJevOverview());
    await settle();
    render(() => useJevOverview()).turnOff();
    expect(render(() => useJevOverview()).busy).toBe(true);
    await settle();
    const r = render(() => useJevOverview());
    expect(api.setJudge).toHaveBeenCalledWith(false, 0.98);
    expect(r.settings?.enabled).toBe(false);
    expect(r.busy).toBe(false);
    expect(toast.success).toHaveBeenCalledWith('turnedOff');
  });

  it('sends one Turn off however fast it is clicked', async () => {
    api.judge.mockResolvedValue(ok(SETTINGS));
    api.judgePrecision.mockResolvedValue(ok({ since: '', rows: [] }));
    api.setJudge.mockResolvedValue(ok({ ...SETTINGS, enabled: false }));
    render(() => useJevOverview());
    await settle();
    const first = render(() => useJevOverview());
    first.turnOff();
    first.turnOff();
    await settle();
    expect(api.setJudge).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('keeps the settings when turning off is refused', async () => {
    api.judge.mockResolvedValue(ok(SETTINGS));
    api.judgePrecision.mockResolvedValue(ok({ since: '', rows: [] }));
    api.setJudge.mockResolvedValue(no());
    render(() => useJevOverview());
    await settle();
    render(() => useJevOverview()).turnOff();
    await settle();
    const r = render(() => useJevOverview());
    expect(r.settings).toEqual(SETTINGS);
    expect(r.busy).toBe(false);
    expect(toast.error).toHaveBeenCalledWith('e');
  });
});

describe('JevOverviewLine', () => {
  it('shows nothing when the settings could not be read', () => {
    expect(line({ settings: null })).toBeNull();
  });

  it('names the banks on and in shadow, never the off ones', () => {
    const t = text(line());
    expect(t).toContain('label');
    expect(t).toContain('onBanks:{"banks":"ENBDseparatorRAKBANK"}');
    expect(t).toContain('shadowBanks:{"banks":"CBD"}');
    expect(t).not.toContain('FAB');
  });

  it('says so when Jev is on but no bank is', () => {
    const t = text(
      line({
        settings: { ...SETTINGS, banks: [{ bankCode: 'FAB', mode: 'off' }] },
      })
    );
    expect(t).toContain('noBank');
    expect(t).not.toContain('onBanks');
  });

  it('gives the Strong precision against the target, in tone', () => {
    const met = line({ strong: { decided: 70, correct: 69 } });
    expect(text(met)).toContain(
      'precision:{"rate":"98.5%","correct":69,"decided":70,"target":"98.0%"}'
    );
    expect(withClass(met, 'text-success')).toHaveLength(1);
    expect(withClass(met, 'text-warning')).toHaveLength(0);
    const below = line({ strong: { decided: 50, correct: 45 } });
    expect(withClass(below, 'text-warning')).toHaveLength(1);
    expect(withClass(below, 'text-success')).toHaveLength(0);
  });

  it('rounds down, so the figure and its tone agree with the daily check', () => {
    // 489 of 499 is 0.97996: below a 0.98 target, as the daily check says.
    const under = line({ strong: { decided: 499, correct: 489 } });
    expect(text(under)).toContain('"rate":"97.9%"');
    expect(withClass(under, 'text-warning')).toHaveLength(1);
    // Exactly on the target meets it.
    const on = line({ strong: { decided: 50, correct: 49 } });
    expect(text(on)).toContain('"rate":"98.0%"');
    expect(withClass(on, 'text-success')).toHaveLength(1);
    expect(strongPermille({ decided: 100, correct: 29 })).toBe(290);
    expect(strongPermille({ decided: 3, correct: 2 })).toBe(666);
    expect(strongPermille({ decided: 7, correct: 7 })).toBe(1000);
  });

  it('says nothing was checked yet, and nothing when the read failed', () => {
    expect(text(line({ strong: null }))).toContain('noneDecided');
    const t = text(line({ strong: undefined }));
    expect(t).not.toContain('precision');
    expect(t).not.toContain('noneDecided');
  });

  it('switched off: says off, and precision only for a week that decided some', () => {
    const off = { ...SETTINGS, enabled: false };
    const t = text(line({ settings: off, strong: null }));
    expect(t).toContain('off');
    expect(t).not.toContain('onBanks');
    expect(t).not.toContain('noneDecided');
    expect(
      text(line({ settings: off, strong: { decided: 4, correct: 4 } }))
    ).toContain('precision:');
  });

  it('offers Turn off only to someone who may, and only while on', () => {
    const turnOff = vi.fn();
    expect(
      findElements(line({ turnOff }, false), (el) => el.type === Button)
    ).toHaveLength(0);
    expect(
      findElements(
        line({ turnOff, settings: { ...SETTINGS, enabled: false } }, true),
        (el) => el.type === Button
      )
    ).toHaveLength(0);
    const [button] = findElements(
      line({ turnOff, busy: true }, true),
      (el) => el.type === Button
    );
    expect(button.props.disabled).toBe(true);
    (button.props.onClick as () => void)();
    expect(turnOff).toHaveBeenCalledTimes(1);
  });
});
