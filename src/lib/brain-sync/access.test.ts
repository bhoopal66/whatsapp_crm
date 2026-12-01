import { describe, expect, it } from 'vitest';

import {
  brainSyncAccess,
  brainSyncAllowedAccounts,
  brainSyncDir,
} from './access';

const A = '0a1b2c3d-1111-4222-8333-444455556666';
const B = 'f0e1d2c3-aaaa-4bbb-8ccc-ddddeeeeffff';

describe('brainSyncDir', () => {
  it('returns a trimmed, resolved absolute path', () => {
    expect(brainSyncDir({ BRAIN_BUNDLE_DIR: '  /srv/brain/../brain/  ' })).toBe(
      '/srv/brain'
    );
  });

  it('is null when unset, empty, relative or holding a NUL', () => {
    expect(brainSyncDir({})).toBeNull();
    expect(brainSyncDir({ BRAIN_BUNDLE_DIR: '   ' })).toBeNull();
    expect(brainSyncDir({ BRAIN_BUNDLE_DIR: 'srv/brain' })).toBeNull();
    expect(brainSyncDir({ BRAIN_BUNDLE_DIR: './brain' })).toBeNull();
    expect(brainSyncDir({ BRAIN_BUNDLE_DIR: '/srv/br\0ain' })).toBeNull();
  });
});

describe('brainSyncAllowedAccounts', () => {
  it('splits on commas and whitespace, lowercases, drops invalid ids', () => {
    const set = brainSyncAllowedAccounts({
      BRAIN_ACCOUNT_IDS: ` ${A.toUpperCase()},\n${B} , not-a-uuid,,${A}x `,
    });
    expect([...set].sort()).toEqual([A, B].sort());
  });

  it('is empty when unset', () => {
    expect(brainSyncAllowedAccounts({}).size).toBe(0);
  });
});

describe('brainSyncAccess', () => {
  const env = { BRAIN_BUNDLE_DIR: '/srv/brain', BRAIN_ACCOUNT_IDS: A };

  it('is enabled for a listed account, ignoring case', () => {
    expect(brainSyncAccess(A.toUpperCase(), env)).toEqual({
      enabled: true,
      dir: '/srv/brain',
    });
  });

  it('is not_allowed for an unlisted account', () => {
    expect(brainSyncAccess(B, env)).toEqual({
      enabled: false,
      reason: 'not_allowed',
    });
  });

  it('is not_configured without a usable dir or allowlist', () => {
    expect(brainSyncAccess(A, { BRAIN_ACCOUNT_IDS: A })).toEqual({
      enabled: false,
      reason: 'not_configured',
    });
    expect(
      brainSyncAccess(A, { BRAIN_BUNDLE_DIR: 'relative', BRAIN_ACCOUNT_IDS: A })
    ).toEqual({ enabled: false, reason: 'not_configured' });
    expect(
      brainSyncAccess(A, {
        BRAIN_BUNDLE_DIR: '/srv/brain',
        BRAIN_ACCOUNT_IDS: 'x',
      })
    ).toEqual({ enabled: false, reason: 'not_configured' });
  });
});
