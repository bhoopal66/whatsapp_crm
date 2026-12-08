import { describe, expect, it } from 'vitest';

import {
  containerIdFromCgroup,
  containerIdFromScope,
  parseCgroupLimit,
  parseCgroupNumber,
  parseCgroupPath,
  parseContainerName,
  parseCpuUsageUsec,
  parseInactiveFile,
  parseLoadavg,
  parseMeminfo,
  parseProcStat,
  parsePssBytes,
  parseSessionId,
  parseStatTicks,
  parseThreads,
  parseUptime,
} from './proc';

const HEX = 'a'.repeat(32) + '0123456789abcdef0123456789abcdef';
const SID = '3f2b9c1e-7d4a-4f8e-9b2c-5a6d7e8f9a0b';
const DIR = '/app/data/sessions';

describe('parseProcStat', () => {
  const text = [
    'cpu  1000 20 300 5000 100 0 50 0 0 0',
    'cpu0 500 10 150 2500 50 0 25 0 0 0',
    'cpu1 500 10 150 2500 50 0 25 0 0 0',
    'intr 123456 0 0',
    'ctxt 987654',
    'btime 1765000000',
    'processes 4242',
    '',
  ].join('\n');

  it('reads idle (idle + iowait), total and the core count', () => {
    expect(parseProcStat(text)).toEqual({
      cpu: { idle: 5100, total: 6470 },
      cores: 2,
    });
  });

  it('refuses text without the all-cores line or without cores', () => {
    expect(parseProcStat('cpu0 1 2 3 4 5\n')).toBeNull();
    expect(parseProcStat('cpu  1 2 3 4 5\n')).toBeNull();
    expect(parseProcStat('cpu  1 2 x 4 5\ncpu0 1 2 3 4 5\n')).toBeNull();
    expect(parseProcStat('cpu  1 2 3\ncpu0 1 2 3\n')).toBeNull();
    expect(parseProcStat('')).toBeNull();
  });
});

describe('parseMeminfo', () => {
  it('reads the four figures in bytes', () => {
    const text = [
      'MemTotal:       65843860 kB',
      'MemFree:         1234567 kB',
      'MemAvailable:   40000000 kB',
      'Buffers:          100000 kB',
      'SwapCached:            0 kB',
      'SwapTotal:       8388604 kB',
      'SwapFree:        8000000 kB',
      'HugePages_Total:       0',
    ].join('\n');
    expect(parseMeminfo(text)).toEqual({
      memTotal: 65843860 * 1024,
      memAvailable: 40000000 * 1024,
      swapTotal: 8388604 * 1024,
      swapFree: 8000000 * 1024,
    });
  });

  it('refuses a file missing a figure or with a wrong unit', () => {
    expect(parseMeminfo('MemTotal: 10 kB\nMemAvailable: 5 kB\n')).toBeNull();
    expect(
      parseMeminfo(
        'MemTotal: 10 MB\nMemAvailable: 5 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'
      )
    ).toBeNull();
  });
});

describe('parseLoadavg / parseUptime', () => {
  it('reads the three load averages', () => {
    expect(parseLoadavg('0.52 1.07 2.30 3/1234 56789\n')).toEqual([
      0.52, 1.07, 2.3,
    ]);
    expect(parseLoadavg('0.52 nope 2.30')).toBeNull();
    expect(parseLoadavg('')).toBeNull();
  });

  it('reads the uptime in seconds', () => {
    expect(parseUptime('93000.17 2000000.50\n')).toBe(93000.17);
    expect(parseUptime('-1 0')).toBeNull();
    expect(parseUptime('')).toBeNull();
  });
});

describe('cgroup files', () => {
  it('reads a single number', () => {
    expect(parseCgroupNumber('734003200\n')).toBe(734003200);
    expect(parseCgroupNumber('max\n')).toBeNull();
    expect(parseCgroupNumber('')).toBeNull();
    expect(parseCgroupNumber('12 34')).toBeNull();
  });

  it('reads a limit: max is no limit, garbage is undefined', () => {
    expect(parseCgroupLimit('max\n')).toBeNull();
    expect(parseCgroupLimit('2147483648\n')).toBe(2147483648);
    expect(parseCgroupLimit('lots\n')).toBeUndefined();
    expect(parseCgroupLimit('')).toBeUndefined();
  });

  it('reads inactive_file from memory.stat', () => {
    const text = [
      'anon 400000000',
      'file 300000000',
      'active_file 100000000',
      'inactive_file 200000000',
      'slab 1000',
    ].join('\n');
    expect(parseInactiveFile(text)).toBe(200000000);
    expect(parseInactiveFile('anon 1\nfile 2\n')).toBeNull();
  });

  it('reads usage_usec from cpu.stat', () => {
    const text =
      'usage_usec 98765432\nuser_usec 60000000\nsystem_usec 38765432\n';
    expect(parseCpuUsageUsec(text)).toBe(98765432);
    expect(parseCpuUsageUsec('user_usec 1\n')).toBeNull();
    expect(parseCpuUsageUsec('usage_usec many\n')).toBeNull();
  });
});

describe('parseSessionId', () => {
  it('finds the id in a space-joined Chrome command line', () => {
    const cmd =
      `/usr/lib/chromium/chromium --type=renderer --no-sandbox ` +
      `--user-data-dir=${DIR}/session-${SID} --lang=en-US --renderer-client-id=7`;
    expect(parseSessionId(cmd, DIR)).toBe(SID);
  });

  it('finds the id in a NUL-separated command line, trailing slash allowed', () => {
    const cmd = [
      '/usr/lib/chromium/chromium',
      '--headless=new',
      `--user-data-dir=${DIR}/session-${SID}/`,
      '',
    ].join('\0');
    expect(parseSessionId(cmd, DIR)).toBe(SID);
    expect(parseSessionId(cmd, `${DIR}/`)).toBe(SID);
  });

  it('returns null for a profile outside the gateway folder', () => {
    expect(
      parseSessionId(
        `chrome --user-data-dir=/home/someone/sessions/session-${SID}`,
        DIR
      )
    ).toBeNull();
    expect(
      parseSessionId(`chrome --user-data-dir=${DIR}-old/session-${SID}`, DIR)
    ).toBeNull();
  });

  it('returns null for anything that is not a valid id', () => {
    expect(
      parseSessionId(`chrome --user-data-dir=${DIR}/session-a/../../etc`, DIR)
    ).toBeNull();
    expect(
      parseSessionId(`chrome --user-data-dir=${DIR}/session-`, DIR)
    ).toBeNull();
    expect(parseSessionId(`chrome --user-data-dir=${DIR}/other`, DIR)).toBe(
      null
    );
    expect(parseSessionId('node /app/dist/main.js', DIR)).toBeNull();
    expect(parseSessionId('', DIR)).toBeNull();
  });

  it('takes only a uuid, never a folder named after a number or a person', () => {
    for (const name of ['971500000000', 'ahmed', `${SID}x`, SID.slice(1)]) {
      expect(
        parseSessionId(`chrome --user-data-dir=${DIR}/session-${name}`, DIR)
      ).toBeNull();
    }
    const upper = SID.toUpperCase();
    expect(
      parseSessionId(`chrome --user-data-dir=${DIR}/session-${upper}`, DIR)
    ).toBe(upper);
  });

  it('returns only the id, never another part of the command line', () => {
    const cmd = `chrome --token=s3cret --user-data-dir=${DIR}/session-${SID} --proxy-server=10.0.0.1:3128`;
    const id = parseSessionId(cmd, DIR);
    expect(id).toBe(SID);
    expect(id).not.toContain('s3cret');
    expect(id).not.toContain('10.0.0.1');
  });
});

describe('per-process files', () => {
  it('reads Pss from smaps_rollup in bytes, not Pss_Anon', () => {
    const text = [
      '55a4c0000000-7ffd00000000 ---p 00000000 00:00 0  [rollup]',
      'Rss:              812340 kB',
      'Pss:              734512 kB',
      'Pss_Dirty:        600000 kB',
      'Pss_Anon:         500000 kB',
    ].join('\n');
    expect(parsePssBytes(text)).toBe(734512 * 1024);
    expect(parsePssBytes('Pss_Anon: 5 kB\n')).toBeNull();
  });

  it('reads Threads from status', () => {
    expect(parseThreads('Name:\tchrome\nState:\tS\nThreads:\t21\n')).toBe(21);
    expect(parseThreads('Name:\tchrome\n')).toBeNull();
  });

  it('reads utime + stime after the last parenthesis', () => {
    // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt
    // majflt cmajflt utime stime ...
    const tail = 'S 1 1 1 0 -1 4194560 100 0 0 0 1500 250 0 0 20 0 21 0';
    expect(parseStatTicks(`4242 (chrome) ${tail}`)).toBe(1750);
    expect(parseStatTicks(`4243 (Web Content) R) ${tail}`)).toBe(1750);
    expect(parseStatTicks(`4244 ((sd-pam)) ${tail}`)).toBe(1750);
  });

  it('refuses a stat line it cannot count', () => {
    expect(parseStatTicks('4242 chrome S 1 1')).toBeNull();
    expect(parseStatTicks('4242 (chrome) S 1 1 1')).toBeNull();
  });

  it('reads the cgroup v2 path', () => {
    expect(parseCgroupPath(`0::/system.slice/docker-${HEX}.scope\n`)).toBe(
      `/system.slice/docker-${HEX}.scope`
    );
    expect(parseCgroupPath('12:pids:/user.slice\n')).toBeNull();
    expect(parseCgroupPath('')).toBeNull();
  });

  it('reads a container id from a docker scope', () => {
    expect(containerIdFromCgroup(`/system.slice/docker-${HEX}.scope`)).toBe(
      HEX
    );
    expect(containerIdFromScope(`docker-${HEX}.scope`)).toBe(HEX);
    expect(containerIdFromCgroup('/system.slice/wacrm.service')).toBeNull();
    expect(
      containerIdFromCgroup(`/system.slice/docker-${HEX.slice(1)}.scope`)
    ).toBeNull();
    expect(
      containerIdFromCgroup(`/system.slice/docker-${HEX.toUpperCase()}.scope`)
    ).toBeNull();
  });
});

describe('parseContainerName', () => {
  it('reads Name without its leading slash', () => {
    expect(
      parseContainerName('{"ID":"x","Name":"/openwa-api","Config":{}}')
    ).toBe('openwa-api');
  });

  it('returns null for an invalid name or text', () => {
    expect(parseContainerName('{"Name":"/bad name"}')).toBeNull();
    expect(parseContainerName('{"Name":42}')).toBeNull();
    expect(parseContainerName('{}')).toBeNull();
    expect(parseContainerName('[]')).toBeNull();
    expect(parseContainerName('not json')).toBeNull();
  });
});
