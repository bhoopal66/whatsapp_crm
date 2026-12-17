import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { callUserIds, withCallPeople } from './call-people';

describe('callUserIds', () => {
  it('names each person a call shows once, the host and writers too', () => {
    expect(
      callUserIds({
        participants: [{ user_id: 'sami' }, { user_id: 'bee' }],
        chat: [{ userId: 'cee' }, { userId: 'bee' }],
        notices: [{ userId: 'gone' }, {}],
        meeting: { host_user_id: 'lina' },
      })
    ).toEqual(['bee', 'cee', 'gone', 'lina', 'sami']);
  });

  it('is empty before the meeting is read', () => {
    expect(
      callUserIds({ participants: [], chat: [], notices: [], meeting: null })
    ).toEqual([]);
  });
});

describe('withCallPeople', () => {
  const bee = { user_id: 'bee', full_name: 'Bee Agent', avatar_url: null };

  it('keeps who was asked for and not named as nameless', () => {
    expect(withCallPeople({}, ['bee', 'cee'], [bee])).toEqual({
      bee: { name: 'Bee Agent', avatarUrl: null },
      cee: { name: '', avatarUrl: null },
    });
  });

  it('keeps the names it has when a read fails', () => {
    const kept = withCallPeople({}, ['bee'], [bee]);
    expect(withCallPeople(kept, ['bee', 'cee'], null)).toEqual({
      bee: { name: 'Bee Agent', avatarUrl: null },
      cee: { name: '', avatarUrl: null },
    });
  });

  it('names somebody a failed read left nameless', () => {
    const failed = withCallPeople({}, ['bee'], null);
    expect(withCallPeople(failed, ['bee'], [bee]).bee.name).toBe('Bee Agent');
  });
});

// The staff list holds only whom the viewer may see (449): a part of the
// room that reads a name from it shows a person in the call as nobody.
describe('the parts of a call', () => {
  const root = join(process.cwd(), 'src/components/meetings');
  // Before the seat is taken, and the picker of people to invite.
  const outside = [
    'room/invite-people.tsx',
    'room/lobby-people.tsx',
    'room/lobby-preview.tsx',
    'room/room-lobby.tsx',
    'session/use-call-people.ts',
  ];
  const files = ['room', 'session'].flatMap((dir) =>
    readdirSync(join(root, dir)).map((name) => `${dir}/${name}`)
  );

  it.each(files.filter((f) => !outside.includes(f)))(
    '%s names people with useCallPeople',
    (file) => {
      expect(readFileSync(join(root, file), 'utf8')).not.toContain(
        'useWorkspaceMembers'
      );
    }
  );
});
