import { describe, expect, it } from 'vitest';

import {
  durationMinutes,
  linkedSession,
  needsPolling,
  sessionName,
  statusTone,
} from './ui';

describe('meeting notes screen helpers', () => {
  it('names a session by its title, else its code', () => {
    expect(
      sessionName({ title: ' Sales ', native_meeting_id: 'abc-defg-hij' })
    ).toBe('Sales');
    expect(
      sessionName({ title: null, native_meeting_id: 'abc-defg-hij' })
    ).toBe('abc-defg-hij');
  });
  it('polls only while something can still change', () => {
    expect(needsPolling([{ status: 'completed', notes_status: 'ready' }])).toBe(
      false
    );
    expect(
      needsPolling([{ status: 'awaiting_admission', notes_status: 'none' }])
    ).toBe(true);
    expect(
      needsPolling([{ status: 'completed', notes_status: 'pending' }])
    ).toBe(true);
  });
  it('tones and lengths', () => {
    expect(statusTone('active')).toBe('live');
    expect(statusTone('failed')).toBe('failed');
    expect(statusTone('completed')).toBe('done');
    expect(statusTone('joining')).toBe('waiting');
    expect(
      durationMinutes('2026-11-29T14:30:00Z', '2026-11-29T14:42:10Z')
    ).toBe(12);
    expect(durationMinutes('2026-11-29T14:30:00Z', null)).toBeNull();
  });
});

describe('linkedSession', () => {
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  it('opens the session a link names, only when it is listed', () => {
    const listed = [{ id: A }, { id: B }];
    expect(linkedSession(`?session=${B}`, listed)).toBe(B);
    expect(linkedSession(`?session=${B.toUpperCase()}`, listed)).toBe(B);
    expect(linkedSession(`?session=${B}`, [{ id: A }])).toBeNull();
    expect(linkedSession('', listed)).toBeNull();
    expect(linkedSession('?session=', listed)).toBeNull();
  });
});
