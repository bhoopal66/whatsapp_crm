import { describe, expect, it } from 'vitest';

import {
  recentDialsKey,
  SWEPT_KEYS,
  sweepPerUserBrowserStorage,
  sweepWorkspaceHandoffs,
  WORKSPACE_HANDOFF_KEYS,
} from './browser-storage-sweep';
import { AUDIENCE_HANDOFF_KEY } from './broadcasts/audience-handoff';
import { draftStorageKey } from './chat/composer';
import { EFFECT_PREF_KEY } from './meetings/effects/prefs';
import { REJOIN_MARKER_KEY } from './meetings/session/session';
import { COMPOSER_PREFILL_PREFIX } from './pbx/timeline';
import { RECYCLE_HANDOFF_KEY } from './recycle/handoff';

function fakeStorage(init: Record<string, string>) {
  const m = new Map(Object.entries(init));
  return {
    m,
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => void m.delete(k),
  };
}

describe('browser storage sweep', () => {
  it('removes drafts (old and new keys) and recent dials, keeps the rest', () => {
    const s = fakeStorage({
      'wacrm.chat.draft.ab': '1',
      [draftStorageKey('U1', 'c1', 't1')]: '2',
      'pbx:recent-dials': '3',
      [recentDialsKey('a1', 'u1')]: '4',
      'wacrm:composer-prefill:c1': 'Hello Ahmed',
      'meetings:rejoin': '{}',
      'meetings:background': 'data:image/png;base64,AA==',
      'recycle.audience.v1': '[]',
      'taamul.broadcast.audienceHandoff': '[]',
      theme: 'dark',
    });
    sweepPerUserBrowserStorage(s);
    expect([...s.m.keys()]).toEqual(['theme']);
  });

  it('names the keys their own modules use', () => {
    expect([...SWEPT_KEYS]).toEqual([
      COMPOSER_PREFILL_PREFIX,
      AUDIENCE_HANDOFF_KEY,
      RECYCLE_HANDOFF_KEY,
      REJOIN_MARKER_KEY,
      EFFECT_PREF_KEY,
    ]);
  });

  it('never throws when storage does', () => {
    const bad = {
      length: 1,
      key: () => {
        throw new Error('blocked');
      },
      removeItem: () => {},
    };
    expect(() => sweepPerUserBrowserStorage(bad)).not.toThrow();
  });

  it('keys differ per user and account', () => {
    expect(draftStorageKey('A', 'c')).not.toBe(draftStorageKey('B', 'c'));
    expect(recentDialsKey('a', 'u1')).not.toBe(recentDialsKey('a', 'u2'));
    expect(recentDialsKey('a', 'u')).not.toBe(recentDialsKey('b', 'u'));
  });
});

describe('workspace switch sweep', () => {
  it('removes the handed-over audiences and prefill, keeps drafts and dials', () => {
    const draft = draftStorageKey('U1', 'c1', 't1');
    const s = fakeStorage({
      [COMPOSER_PREFILL_PREFIX + 'c1']: 'Hello Ahmed',
      [AUDIENCE_HANDOFF_KEY]: '[]',
      [RECYCLE_HANDOFF_KEY]: '[]',
      [draft]: 'unsent',
      [recentDialsKey('a1', 'u1')]: '4',
      'meetings:rejoin': '{}',
      theme: 'dark',
    });
    sweepWorkspaceHandoffs(s);
    expect([...s.m.keys()].sort()).toEqual(
      [draft, recentDialsKey('a1', 'u1'), 'meetings:rejoin', 'theme'].sort()
    );
  });

  it('names the keys their own modules use', () => {
    expect([...WORKSPACE_HANDOFF_KEYS]).toEqual([
      COMPOSER_PREFILL_PREFIX,
      AUDIENCE_HANDOFF_KEY,
      RECYCLE_HANDOFF_KEY,
    ]);
  });

  it('never throws on blocked storage', () => {
    expect(() =>
      sweepWorkspaceHandoffs({
        get length(): number {
          throw new Error('blocked');
        },
        key: () => null,
        removeItem: () => {},
      })
    ).not.toThrow();
  });
});
