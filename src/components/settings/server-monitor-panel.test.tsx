import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import type { ServerMonitorView } from '@/lib/server-monitor/view-types';

import { Meter } from './server-monitor/meter';
import { ServerMonitorFigures } from './server-monitor/monitor-figures';

// The figures are rendered from the route's answer alone; the fetching
// wrapper around them needs a browser. Names from the response must come
// out as text, never as markup.

const GB = 1024 ** 3;
const AT = 1_800_000_000_000;
const HOSTILE = '<img src=x onerror=alert(1)>';

function view(over: Partial<ServerMonitorView> = {}): ServerMonitorView {
  return {
    at: AT,
    ageMs: 12_000,
    stale: false,
    intervalMs: 60_000,
    host: {
      uptimeS: 2 * 86_400 + 4 * 3_600,
      cores: 24,
      load: [2.1, 2, 1.9],
      cpuPct: 5,
      memTotal: 62.9 * GB,
      memAvailable: 53.3 * GB,
      swapTotal: 0,
      swapFree: 0,
    },
    volumes: [
      { key: 'system', total: 78 * GB, free: 41 * GB },
      { key: 'nas', error: 'unavailable' },
    ],
    services: [
      {
        key: 'openwa-api',
        kind: 'container',
        mem: 6.3 * GB,
        memLimit: 24 * GB,
        cpuPct: 17,
        tasks: 1_520,
        tasksLimit: 4_096,
      },
      {
        key: 'my-sidecar',
        kind: 'container',
        mem: GB,
        memLimit: null,
        cpuPct: null,
        tasks: null,
        tasksLimit: null,
      },
    ],
    gateway: {
      measuredAt: AT,
      service: 'openwa-api',
      numbers: [
        {
          configId: 'n1',
          label: 'Sales line',
          personal: false,
          ownerUserId: null,
          status: 'connected',
          running: true,
          mem: 1.2 * GB,
          procs: 9,
          tasks: 180,
          cpuPct: 3,
        },
        {
          configId: 'n2',
          label: HOSTILE,
          personal: true,
          ownerUserId: 'u1',
          status: 'disconnected',
          running: false,
          mem: null,
          procs: null,
          tasks: null,
          cpuPct: null,
        },
      ],
      others: { count: 0, mem: 0 },
      otherMem: 0.4 * GB,
    },
    history: [],
    ...over,
  };
}

function render(v: ServerMonitorView) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ServerMonitorFigures
        view={v}
        memberName={(id) => (id === 'u1' ? 'Mariam Haddad' : 'Unknown')}
      />
    </NextIntlClientProvider>
  );
}

describe('ServerMonitorFigures', () => {
  it('lists the numbers with the personal badge and owner', () => {
    const html = render(view());
    expect(html).toContain('Sales line');
    expect(html).toContain('Personal');
    expect(html).toContain('Mariam Haddad');
    expect(html).toContain('Not running');
    expect(html).toContain('Room for about');
  });

  it('shows other numbers on this server only when there are some', () => {
    expect(render(view())).not.toContain('Other numbers on this server');
    const base = view();
    const withOthers = view({
      gateway: { ...base.gateway!, others: { count: 3, mem: 2 * GB } },
    });
    expect(render(withOthers)).toContain('Other numbers on this server');
  });

  it('has no WhatsApp section without a gateway', () => {
    const html = render(view({ gateway: null }));
    expect(html).not.toContain('WhatsApp numbers');
    expect(html).toContain('Services');
  });

  it('warns that the figures are old only when stale', () => {
    expect(render(view())).not.toContain('the collector has stopped');
    expect(render(view({ stale: true }))).toContain(
      'the collector has stopped'
    );
  });

  it('marks a volume that does not answer', () => {
    expect(render(view())).toContain('Not answering');
    expect(
      render(view({ volumes: [{ key: 'system', total: GB, free: GB }] }))
    ).not.toContain('Not answering');
  });

  it('names known services and shows unknown ones raw', () => {
    const html = render(view());
    expect(html).toContain('WhatsApp gateway');
    expect(html).toContain('my-sidecar');
  });

  it('renders a hostile label as text', () => {
    const html = render(view());
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
  });

  it('asks for room in the gateway when almost full', () => {
    const base = view();
    const full = view({
      services: [{ ...base.services[0], mem: 23 * GB }, base.services[1]],
    });
    expect(render(full)).toContain('Almost full');
  });

  it('explains the empty chart with too little history', () => {
    expect(render(view())).toContain('The chart fills in');
    const two = view({
      history: [
        [AT - 300_000, 4, 9, 14],
        [AT, 5, 11, 15],
      ],
    });
    expect(render(two)).not.toContain('The chart fills in');
  });

  it('draws no NaN or Infinity for a zero limit', () => {
    const base = view();
    for (const used of [0, 5]) {
      const html = render(
        view({
          services: [
            {
              ...base.services[0],
              mem: used,
              memLimit: 0,
              tasks: used,
              tasksLimit: 0,
            },
          ],
        })
      );
      expect(html).not.toContain('NaN');
      expect(html).not.toContain('Infinity');
    }
  });

  it('names the volume meter by the name the row shows', () => {
    const html = render(view());
    expect(html).toContain('aria-label="System disk"');
    expect(html).not.toContain('aria-label="system"');
  });
});

describe('Meter', () => {
  it.each([NaN, Infinity, -Infinity])('draws %s as empty', (pct) => {
    const html = renderToStaticMarkup(<Meter pct={pct} label="x" />);
    expect(html).toContain('width:0%');
    expect(html).toContain('aria-valuenow="0"');
  });
});
