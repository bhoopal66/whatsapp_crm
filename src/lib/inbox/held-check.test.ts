import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import {
  createHeldCheck,
  HELD_CHECK_CHUNK,
  HELD_CHECK_GAP_MS,
  heldAnswer,
} from './held-check';

function setup(
  ids: string[],
  // The ids of a chunk that are still readable.
  answer: (chunk: string[]) => Promise<string[]> = async (chunk) => chunk,
  signedIn = async () => true,
  // Of a chunk, the ids the list shows no longer.
  left: (chunk: string[]) => string[] = () => []
) {
  let now = 1_000;
  const read = vi.fn(answer);
  const drop = vi.fn();
  const refresh = vi.fn();
  const check = createHeldCheck({
    held: () => new Set(ids),
    read: async (chunk) => ({ visible: await read(chunk), left: left(chunk) }),
    drop,
    refresh,
    signedIn,
    now: () => now,
  });
  return { check, read, drop, refresh, pass: (ms: number) => (now += ms) };
}

describe('createHeldCheck', () => {
  it('drops the rows the read no longer returns', async () => {
    const t = setup(['a', 'b', 'c'], async (chunk) =>
      chunk.filter((id) => id !== 'b')
    );
    await t.check.run();
    expect(t.drop.mock.calls).toEqual([[['b']]]);
  });

  it('drops nothing when every row is still there', async () => {
    const t = setup(['a']);
    await t.check.run();
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('asks in chunks, and drops nothing when one of them fails', async () => {
    const ids = Array.from({ length: HELD_CHECK_CHUNK + 1 }, (_, i) => `c${i}`);
    const t = setup(ids, async (chunk) => {
      if (chunk.length === 1) throw new Error('timeout');
      return chunk.slice(1);
    });
    await t.check.run();
    expect(t.read.mock.calls.map(([c]) => c.length)).toEqual([
      HELD_CHECK_CHUNK,
      1,
    ]);
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('takes an answer without any row for a lost session', async () => {
    const t = setup(
      ['a', 'b'],
      async () => [],
      async () => false
    );
    await t.check.run();
    expect(t.read).toHaveBeenCalledTimes(1);
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('drops every row when, signed in, it answers so twice', async () => {
    const t = setup(['a', 'b'], async () => []);
    await t.check.run();
    expect(t.read).toHaveBeenCalledTimes(2);
    expect(t.drop.mock.calls).toEqual([[['a', 'b']]]);
    let first = true;
    const u = setup(['a', 'b'], async (chunk) => {
      if (!first) return chunk;
      first = false;
      return [];
    });
    await u.check.run();
    expect(u.drop).not.toHaveBeenCalled();
  });

  it('a failed check does not use up the minute', async () => {
    let up = false;
    const t = setup(['a', 'b'], async () => {
      if (!up) throw new Error('timeout');
      return ['a'];
    });
    await t.check.run();
    up = true;
    await t.check.run();
    expect(t.drop.mock.calls).toEqual([[['b']]]);
  });

  it('asks at most once a minute, and not once stopped', async () => {
    const t = setup(['a']);
    await t.check.run();
    t.pass(HELD_CHECK_GAP_MS - 1);
    await t.check.run();
    expect(t.read).toHaveBeenCalledTimes(1);
    t.pass(1);
    await t.check.run();
    expect(t.read).toHaveBeenCalledTimes(2);
    t.check.stop();
    t.pass(HELD_CHECK_GAP_MS);
    await t.check.run();
    expect(t.read).toHaveBeenCalledTimes(2);
  });
});

describe('createHeldCheck, a chat that left the list', () => {
  it('reads it again and does not drop it: it is still readable', async () => {
    const t = setup(['a', 'b', 'c'], undefined, undefined, (chunk) =>
      chunk.filter((id) => id === 'b')
    );
    await t.check.run();
    expect(t.refresh).toHaveBeenCalledTimes(1);
    expect(t.refresh).toHaveBeenCalledWith(['b']);
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('reads nothing again when nothing left', async () => {
    const t = setup(['a', 'b']);
    await t.check.run();
    expect(t.refresh).not.toHaveBeenCalled();
  });

  it('drops a chat that cannot be read, whatever else is said of it', async () => {
    const t = setup(
      ['a', 'b'],
      async (chunk) => chunk.filter((id) => id !== 'b'),
      undefined,
      () => ['b']
    );
    await t.check.run();
    expect(t.drop).toHaveBeenCalledWith(['b']);
    expect(t.refresh).not.toHaveBeenCalled();
  });

  it('gathers what left from every chunk', async () => {
    const ids = Array.from({ length: HELD_CHECK_CHUNK + 1 }, (_, i) => `c${i}`);
    const t = setup(ids, undefined, undefined, (chunk) => [chunk[0]]);
    await t.check.run();
    expect(t.refresh).toHaveBeenCalledWith(['c0', `c${HELD_CHECK_CHUNK}`]);
  });
});

describe('heldAnswer', () => {
  const mine = { id: 'mine', assigned_agent_id: 'me', personal_owner_id: null };
  const handedOn = {
    id: 'handed-on',
    assigned_agent_id: 'someone',
    personal_owner_id: null,
  };
  const myPersonal = {
    id: 'my-personal',
    assigned_agent_id: null,
    personal_owner_id: 'me',
  };
  const shared = {
    id: 'shared',
    assigned_agent_id: 'someone',
    personal_owner_id: null,
  };
  const rows = [mine, handedOn, myPersonal, shared];
  const everyId = ['mine', 'handed-on', 'my-personal', 'shared'];
  // What the list holds: each chat as it was when it was assigned to me.
  const heldAsMine = (id: string) => ({
    id,
    assigned_agent_id: 'me',
    personal_owner_id: null,
  });

  it('every row read back is still readable, in any list', () => {
    expect(heldAnswer(rows, heldAsMine, 'me', ['shared']).visible).toEqual(
      everyId
    );
    expect(heldAnswer(rows, heldAsMine, null, []).visible).toEqual(everyId);
  });

  it('a list that shows all RLS returns has nothing that left', () => {
    expect(heldAnswer(rows, heldAsMine, null, []).left).toEqual([]);
  });

  it('My chats: a chat handed on left, and is still readable', () => {
    const answer = heldAnswer(rows, heldAsMine, 'me', ['shared']);
    expect(answer.left).toEqual(['handed-on']);
    expect(answer.visible).toContain('handed-on');
  });

  it('a share that ended leaves too', () => {
    expect(heldAnswer(rows, heldAsMine, 'me', []).left).toEqual([
      'handed-on',
      'shared',
    ]);
  });

  it('a chat whose held row already shows it handed on is not read again', () => {
    const held = (id: string) =>
      id === 'handed-on' ? handedOn : heldAsMine(id);
    expect(heldAnswer(rows, held, 'me', ['shared']).left).toEqual([]);
  });

  it('a row the list holds no longer is not read again', () => {
    expect(heldAnswer(rows, () => undefined, 'me', ['shared']).left).toEqual(
      []
    );
  });
});

// The component cannot be mounted here (no DOM): its held check must at
// least reach the functions above, and read a chat that left again
// rather than report it gone (which closes it under its reader).
describe('conversation-list.tsx', () => {
  const src = readFileSync(
    new URL('../../components/inbox/conversation-list.tsx', import.meta.url),
    'utf8'
  );

  it('answers the held check with heldAnswer, from the columns it reads', () => {
    expect(src).toContain('.select(HELD_CHECK_COLUMNS)');
    expect(src).toContain('return heldAnswer(');
    expect(src).toContain('(id) => heldRowsRef.current.get(id),');
  });

  it('reports gone only what the held check drops', () => {
    // Once: the held check's own drop (the load type spells it another way).
    expect(src.match(/\{ mode: 'gone', ids \}/g)).toHaveLength(1);
    expect(src).toMatch(
      /drop: \(ids\) =>\s+onConversationsLoadedRef\.current\(\[\], \{ mode: 'gone', ids \}\),/
    );
  });

  it('folds the rows it reads again in as a delta', () => {
    expect(src).toContain('refresh: (ids) => void refreshLeft(ids),');
    expect(src).toMatch(
      /const refreshLeft = async[\s\S]*?onConversationsLoadedRef\.current\(rows, \{ mode: 'delta' \}\);/
    );
  });
});
