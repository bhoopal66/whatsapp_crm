import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SNAPSHOT_FILE,
  serverMonitorAllowed,
  serverMonitorAllowedAccounts,
  serverMonitorFile,
} from './access';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('serverMonitorAllowed', () => {
  it('is off for everyone when the server names no workspace', () => {
    expect(serverMonitorAllowed(A, {})).toBe(false);
    expect(serverMonitorAllowed(A, { SERVER_MONITOR_ACCOUNT_IDS: '' })).toBe(
      false
    );
    expect(serverMonitorAllowed(A, { SERVER_MONITOR_ACCOUNT_IDS: ' , ' })).toBe(
      false
    );
  });

  it('allows only the workspaces named, in any case and spacing', () => {
    const env = { SERVER_MONITOR_ACCOUNT_IDS: ` ${A.toUpperCase()},\n${B} ` };
    expect(serverMonitorAllowed(A, env)).toBe(true);
    expect(serverMonitorAllowed(B.toUpperCase(), env)).toBe(true);
    expect(
      serverMonitorAllowed('33333333-3333-4333-8333-333333333333', env)
    ).toBe(false);
  });

  it('drops anything that is not a workspace id, never widening the list', () => {
    const env = { SERVER_MONITOR_ACCOUNT_IDS: `*, all, true, ${A}x, ${A}` };
    expect([...serverMonitorAllowedAccounts(env)]).toEqual([A]);
    expect(serverMonitorAllowed('*', env)).toBe(false);
    expect(serverMonitorAllowed('', env)).toBe(false);
  });
});

describe('serverMonitorFile', () => {
  it('is the default when unset or blank', () => {
    expect(serverMonitorFile({})).toBe(DEFAULT_SNAPSHOT_FILE);
    expect(serverMonitorFile({ SERVER_MONITOR_FILE: '  ' })).toBe(
      DEFAULT_SNAPSHOT_FILE
    );
  });

  it('takes an absolute path, resolved', () => {
    expect(
      serverMonitorFile({ SERVER_MONITOR_FILE: '/run/x/../y/snap.json' })
    ).toBe('/run/y/snap.json');
  });

  it('answers no file for a path that is not absolute, without falling back', () => {
    expect(serverMonitorFile({ SERVER_MONITOR_FILE: 'snap.json' })).toBeNull();
    expect(
      serverMonitorFile({ SERVER_MONITOR_FILE: './run/snap.json' })
    ).toBeNull();
    expect(
      serverMonitorFile({ SERVER_MONITOR_FILE: '/run/a\0b.json' })
    ).toBeNull();
  });
});
