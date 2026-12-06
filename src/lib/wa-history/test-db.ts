// Test-only: a chainable fake Supabase client for the wa-history routes.
// Every chain records its calls and resolves to `results[table]`: a
// value, or an array used as a queue (one entry per awaited chain).

export interface FakeCall {
  client: string;
  table: string;
  op: string;
  args: unknown[];
}

export interface FakeState {
  results: Record<string, unknown>;
  rpc: Record<string, unknown>;
  storage: Record<string, unknown>;
  calls: FakeCall[];
}

export function fakeState(): FakeState {
  return { results: {}, rpc: {}, storage: {}, calls: [] };
}

function take(state: FakeState, key: string): unknown {
  const v = state.results[key];
  return Array.isArray(v) ? v.shift() : v;
}

export function fakeClient(state: FakeState, client: string) {
  return {
    from(table: string) {
      const q: Record<string, unknown> = {};
      for (const op of ['select', 'eq', 'order', 'limit', 'or', 'lt', 'gt']) {
        q[op] = (...args: unknown[]) => {
          state.calls.push({ client, table, op, args });
          return q;
        };
      }
      q.maybeSingle = async () => take(state, table);
      q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
        Promise.resolve(take(state, table)).then(ok, bad);
      return q;
    },
    async rpc(name: string, args: unknown) {
      state.calls.push({ client, table: name, op: 'rpc', args: [args] });
      return state.rpc[name] ?? { data: null, error: null };
    },
    storage: {
      from(bucket: string) {
        const op =
          (name: string) =>
          async (...args: unknown[]) => {
            state.calls.push({ client, table: bucket, op: name, args });
            const v = state.storage[name];
            return typeof v === 'function' ? v(...args) : v;
          };
        return {
          list: op('list'),
          createSignedUploadUrl: op('createSignedUploadUrl'),
        };
      },
    },
  };
}
