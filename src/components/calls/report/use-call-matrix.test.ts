import { describe, expect, it } from 'vitest';

import { CALL_MATRIX_FIXTURE as M } from '@/lib/pbx/call-matrix.fixture';
import { createMatrixLoader, type MatrixState } from './use-call-matrix';

function setup() {
  let state: MatrixState = {
    query: null,
    matrix: null,
    at: 0,
    error: null,
    loading: false,
  };
  const waiting: ((res: Response) => void)[] = [];
  const loader = createMatrixLoader(
    (update) => {
      state = update(state);
    },
    () => new Promise<Response>((resolve) => waiting.push(resolve))
  );
  const answer = (i: number, scope: 'workspace' | 'team') =>
    waiting[i](Response.json({ ...M, scope }));
  return { loader, waiting, answer, state: () => state };
}

describe('createMatrixLoader', () => {
  it('never lets a late answer replace a newer one', async () => {
    const s = setup();
    const first = s.loader.load('a');
    const second = s.loader.load('b');
    s.answer(1, 'team');
    await second;
    s.answer(0, 'workspace');
    await first;
    expect(s.state().query).toBe('b');
    expect(s.state().matrix?.scope).toBe('team');
  });

  it('keeps the figures when a refresh fails, not after a refusal', async () => {
    const s = setup();
    const load = s.loader.load('a');
    s.answer(0, 'team');
    await load;
    const refresh = s.loader.load('a');
    expect(s.state()).toMatchObject({ loading: true, query: 'a' });
    s.waiting[1](new Response('{}', { status: 500 }));
    await refresh;
    expect(s.state()).toMatchObject({ error: 'failed', loading: false });
    expect(s.state().matrix).not.toBeNull();
    const refused = s.loader.load('a');
    s.waiting[2](new Response('{}', { status: 403 }));
    await refused;
    expect(s.state()).toMatchObject({ error: 'forbidden', matrix: null });
  });

  it('drops the old figures when another question fails', async () => {
    const s = setup();
    const load = s.loader.load('a');
    s.answer(0, 'team');
    await load;
    const other = s.loader.load('b');
    s.waiting[1](new Response('{}', { status: 503 }));
    await other;
    expect(s.state()).toMatchObject({
      query: 'b',
      error: 'migration',
      matrix: null,
    });
  });
});
