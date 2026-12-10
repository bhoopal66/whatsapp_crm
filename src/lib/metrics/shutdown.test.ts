import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installShutdownSignals,
  isShuttingDown,
  markShuttingDown,
  resetShutdownForTests,
  shutdownSignal,
} from './shutdown';

function fakeProcess() {
  return new EventEmitter() as EventEmitter & Pick<NodeJS.Process, 'once'>;
}

describe('shutdown flag', () => {
  afterEach(() => {
    resetShutdownForTests();
    vi.restoreAllMocks();
  });

  it('starts serving and flips once marked', () => {
    expect(isShuttingDown()).toBe(false);
    markShuttingDown();
    expect(isShuttingDown()).toBe(true);
  });

  it('lives on globalThis so another bundled copy sees it', () => {
    markShuttingDown();
    const g = globalThis as unknown as Record<symbol, unknown>;
    expect(g[Symbol.for('wacrm.shuttingDown')]).toBe(true);
  });

  it.each(['SIGTERM', 'SIGINT'])('%s sets the flag', (signal) => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const proc = fakeProcess();
    installShutdownSignals(proc);
    expect(isShuttingDown()).toBe(false);
    proc.emit(signal);
    expect(isShuttingDown()).toBe(true);
  });

  it('aborts the signal jobs wait on, whoever asked for it first', async () => {
    const before = shutdownSignal();
    expect(before.aborted).toBe(false);
    // Another bundled copy of this module, as a route chunk has.
    vi.resetModules();
    const copy = await import('./shutdown');
    expect(copy.shutdownSignal()).toBe(before);
    copy.markShuttingDown();
    expect(before.aborted).toBe(true);
    expect(shutdownSignal().aborted).toBe(true);
  });

  it('installs its listeners once per process', () => {
    const proc = fakeProcess();
    installShutdownSignals(proc);
    installShutdownSignals(proc);
    expect(proc.listenerCount('SIGTERM')).toBe(1);
    expect(proc.listenerCount('SIGINT')).toBe(1);
  });
});
