import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import type { ServerMonitorView } from '@/lib/server-monitor/view-types';

import { Meter } from './server-monitor/meter';
import { ServerMonitorFigures } from './server-monitor/monitor-figures';
import { useMonitorFormat } from './server-monitor/use-monitor-format';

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

function render(
  v: ServerMonitorView,
  numbersBehind?: { at: Date; now: Date } | null
) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ServerMonitorFigures
        view={v}
        memberName={(id) => (id === 'u1' ? 'Mariam Haddad' : 'Unknown')}
        numbersBehind={numbersBehind}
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

  it('says how old the numbers figures are only when they are behind', () => {
    const now = new Date(AT);
    const old = render(view(), { at: new Date(AT - 10 * 60_000), now });
    expect(old).toContain(
      'These figures were measured 10 minutes ago. The numbers could not be measured since.'
    );
    expect(old).not.toContain('Measured about once a minute.');
    expect(old).toContain('Numbers on Whapi or Meta run on the provider');
    const current = render(view());
    expect(current).toContain('Measured about once a minute.');
    expect(current).not.toContain('could not be measured since');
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

  it('heads the stat tiles with short figures', () => {
    const html = render(view());
    expect(html).toContain('24 cores');
    expect(html).not.toContain('load');
    // The system disk: free space first, what is used on the small line.
    expect(html).toContain('>41 GB free</p>');
    expect(html).toContain('37 of 78 GB used');
    expect(html).toContain('2 d 4 h');
    const short = view({ host: { ...view().host, uptimeS: 12 * 60 } });
    expect(render(short)).toContain('12 min');
  });

  it('says no disk is reported without a system volume, never another', () => {
    const html = render(
      view({ volumes: [{ key: 'nas', total: 2048 * GB, free: 1024 * GB }] })
    );
    expect(html).toContain('No disk reported');
    expect(html).not.toContain('>1 TB free</p>');
    expect(html).not.toContain('of 2 TB used');
    expect(html).toContain('NAS share');
  });

  it('lists services by memory and CPU, with no task column', () => {
    const base = view();
    const html = render(
      view({
        services: [
          base.services[0],
          { ...base.services[1], tasks: 12, tasksLimit: 77_142 },
          {
            key: 'supabase-db',
            kind: 'container',
            mem: 894 * 1024 ** 2,
            memLimit: null,
            cpuPct: 42,
            tasks: 60,
            tasksLimit: 77_142,
          },
        ],
      })
    );
    expect(html).not.toContain('77,142');
    expect(html).not.toContain('>Tasks<');
    // 42 % of one core on 24 cores; 17 % of one core.
    expect(html).toContain('1.8%');
    expect(html).toContain('0.7%');
    expect(html).toContain('CPU is the share of the whole server (24 cores).');
    // A bar only against the service's own limit.
    expect(html).toContain('6.3 GB of 24 GB');
    expect(html).toContain('aria-label="WhatsApp gateway: 6.3 GB of 24 GB"');
    expect(html).not.toContain('aria-label="Database:');
  });

  it('puts unnamed containers under their own heading, in the same type', () => {
    const html = render(view());
    expect(html).toContain('Other containers');
    expect(html.indexOf('WhatsApp gateway')).toBeLessThan(
      html.indexOf('Other containers')
    );
    expect(html.indexOf('Other containers')).toBeLessThan(
      html.indexOf('my-sidecar')
    );
    const cell = html.match(/<td[^>]*>my-sidecar<\/td>/)?.[0] ?? '';
    expect(cell).not.toBe('');
    expect(cell).not.toMatch(/text-xs|font-mono/);

    const base = view();
    expect(render(view({ services: [base.services[0]] }))).not.toContain(
      'Other containers'
    );
  });

  it('names the gateway figures in plain words', () => {
    const html = render(view());
    expect(html).toContain('Processes and threads 1,520 of 4,096');
    expect(html).toContain('The gateway program');
    expect(html).not.toContain('Tasks ');
  });

  it('gives a number without a label a fallback title', () => {
    const base = view();
    const [shared, personal] = base.gateway!.numbers;
    const html = render(
      view({
        gateway: {
          ...base.gateway!,
          numbers: [
            { ...shared, label: '' },
            { ...personal, label: '  ' },
          ],
        },
      })
    );
    expect(html).toContain('>Unnamed number</p>');
    expect(html).toContain('>Personal number</p>');
  });

  it('flags a linked number with no browser, plainly any other', () => {
    const base = view();
    const [running, stopped] = base.gateway!.numbers;
    const linked = { ...stopped, configId: 'n3', status: 'connected' };
    const html = render(
      view({ gateway: { ...base.gateway!, numbers: [running, linked] } })
    );
    expect(html).toContain('Linked, but not running');
    expect(html).toMatch(/text-warning[^"]*"><svg[^>]*>.*?Linked, but not/);
    // Only the running number keeps the green badge.
    expect(html.match(/>Linked<\/span>/g)).toHaveLength(1);
    expect(html).not.toContain('>Not running<');

    const plain = render(view());
    expect(plain).toContain('>Not running</p>');
    expect(plain).toContain('Not linked');
    expect(plain).not.toContain('Linked, but not running');
  });

  it('draws each number memory bar without a track', () => {
    const html = render(view());
    expect(html).toContain('data-slot="magnitude-bar"');
    expect(html).not.toContain('aria-label="Sales line: Memory"');
  });

  it('draws the charts left to right in every language', () => {
    const two = view({
      history: [
        [AT - 300_000, 4, 9, 14],
        [AT, 5, 11, 15],
      ],
    });
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="ar" messages={ar} timeZone="UTC">
        <ServerMonitorFigures view={two} memberName={() => 'x'} />
      </NextIntlClientProvider>
    );
    expect(html.match(/<div dir="ltr" class="h-40">/g)).toHaveLength(2);
  });

  it('times a chart point with its day unless it is today', () => {
    const at = Date.UTC(2026, 11, 7, 14, 15);
    function Probe({ now }: { now: number }) {
      return <>{useMonitorFormat().pointTime(at, now)}</>;
    }
    const time = (now: number) =>
      renderToStaticMarkup(
        <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
          <Probe now={now} />
        </NextIntlClientProvider>
      );
    expect(time(Date.UTC(2026, 11, 7, 20, 0))).toBe('2:15 PM');
    expect(time(Date.UTC(2026, 11, 8, 9, 0))).toBe('Dec 7, 2:15 PM');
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
