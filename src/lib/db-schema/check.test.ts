import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LATEST_MIGRATION,
  cachedSchemaStatus,
  checkSchema,
  resetSchemaCacheForTests,
  summarise,
} from './check';
import expected from './expected-markers.json';
import type { SchemaMarker } from './markers';

const M: SchemaMarker[] = [
  { file: '100_a.sql', kind: 'table', schema: 'public', name: 'a' },
  { file: '101_b.sql', kind: 'function', schema: 'private', name: 'b' },
  {
    file: '102_c.sql',
    kind: 'column',
    schema: 'public',
    name: 'a',
    column: 'c',
  },
];

function client(answer: { data?: unknown; error?: unknown } | Error) {
  const rpc = vi.fn(() => ({
    abortSignal: () =>
      answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve({ data: null, error: null, ...answer }),
  }));
  return { rpc } as unknown as Parameters<typeof checkSchema>[0] & {
    rpc: typeof rpc;
  };
}

afterEach(() => {
  resetSchemaCacheForTests();
  vi.restoreAllMocks();
});

describe('summarise', () => {
  it('is ok when every marker is there', () => {
    expect(summarise(M, [true, true, true])).toMatchObject({
      state: 'ok',
      missing: [],
      checked: 3,
      latest: LATEST_MIGRATION,
    });
  });

  it('names the files whose marker is absent, in order', () => {
    expect(summarise(M, [false, true, false])).toMatchObject({
      state: 'behind',
      missing: ['100_a.sql', '102_c.sql'],
    });
  });

  it('is an error when the answer does not fit the question', () => {
    expect(summarise(M, [true]).state).toBe('error');
    expect(summarise(M, null).state).toBe('error');
  });
});

describe('checkSchema', () => {
  it('sends each marker without the file name', async () => {
    const c = client({ data: [true, true, true] });
    const status = await checkSchema(c, M);
    expect(status.state).toBe('ok');
    expect(c.rpc).toHaveBeenCalledWith('schema_markers_present', {
      markers: [
        { kind: 'table', schema: 'public', name: 'a' },
        { kind: 'function', schema: 'private', name: 'b' },
        { kind: 'column', schema: 'public', name: 'a', column: 'c' },
      ],
    });
  });

  it('reads a missing check function as 462 missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const code of ['PGRST202', '42883']) {
      const status = await checkSchema(client({ error: { code } }), M);
      expect(status).toMatchObject({
        state: 'no_check',
        missing: ['462_schema_markers.sql'],
      });
    }
  });

  it('fails closed on any other error or a throw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      (await checkSchema(client({ error: { code: '57014' } }), M)).state
    ).toBe('error');
    expect((await checkSchema(client(new Error('down')), M)).state).toBe(
      'error'
    );
  });

  it('the committed markers include 462 itself', async () => {
    const c = client({ data: [] });
    await checkSchema(c);
    const sent = (c.rpc.mock.calls[0] as unknown[])[1] as {
      markers: Array<{ name: string }>;
    };
    expect(sent.markers.some((m) => m.name === 'schema_markers_present')).toBe(
      true
    );
    expect(LATEST_MIGRATION >= '462_schema_markers.sql').toBe(true);
  });
});

describe('cachedSchemaStatus', () => {
  it('keeps an answer for five minutes unless asked fresh', async () => {
    const c = client({ data: expected.markers.map(() => true) });
    await cachedSchemaStatus(c, { now: 0 });
    await cachedSchemaStatus(c, { now: 299_000 });
    expect(c.rpc).toHaveBeenCalledTimes(1);
    await cachedSchemaStatus(c, { now: 299_000, fresh: true });
    expect(c.rpc).toHaveBeenCalledTimes(2);
    await cachedSchemaStatus(c, { now: 299_000 + 300_000 });
    expect(c.rpc).toHaveBeenCalledTimes(3);
  });

  it('keeps an error or a missing check for 15 seconds only', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = client({ error: { code: '57014' } });
    await cachedSchemaStatus(bad, { now: 0 });
    await cachedSchemaStatus(bad, { now: 14_000 });
    expect(bad.rpc).toHaveBeenCalledTimes(1);
    await cachedSchemaStatus(bad, { now: 16_000 });
    expect(bad.rpc).toHaveBeenCalledTimes(2);
    resetSchemaCacheForTests();
    const none = client({ error: { code: 'PGRST202' } });
    await cachedSchemaStatus(none, { now: 0 });
    await cachedSchemaStatus(none, { now: 16_000 });
    expect(none.rpc).toHaveBeenCalledTimes(2);
  });

  it('shares one running request, fresh callers too', async () => {
    let release: (v: { data: boolean[]; error: null }) => void = () => {};
    const rpc = vi.fn(() => ({
      abortSignal: () =>
        new Promise((r) => {
          release = r;
        }),
    }));
    const c = { rpc } as unknown as Parameters<typeof checkSchema>[0];
    const a = cachedSchemaStatus(c, { now: 0 });
    const b = cachedSchemaStatus(c, { now: 1, fresh: true });
    const d = cachedSchemaStatus(c, { now: 2 });
    expect(rpc).toHaveBeenCalledTimes(1);
    release({ data: [], error: null });
    const [sa, sb, sd] = await Promise.all([a, b, d]);
    expect(sb).toBe(sa);
    expect(sd).toBe(sa);
  });
});
