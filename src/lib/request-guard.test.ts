import { describe, expect, it, vi } from 'vitest';
import { createOnceGuard, createRequestGuard } from './request-guard';

describe('createRequestGuard', () => {
  it('only the latest request is current', () => {
    const g = createRequestGuard();
    const a = g.begin();
    expect(g.isCurrent(a)).toBe(true);
    const b = g.begin();
    expect(g.isCurrent(a)).toBe(false);
    expect(g.isCurrent(b)).toBe(true);
  });

  it('invalidate makes an in-flight request stale', () => {
    const g = createRequestGuard();
    const a = g.begin();
    g.invalidate();
    expect(g.isCurrent(a)).toBe(false);
  });
});

describe('createOnceGuard', () => {
  it('a second call in the same tick does nothing', () => {
    const g = createOnceGuard();
    const fn = vi.fn();
    g.run(fn);
    g.run(fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('reset allows the next open to confirm again', () => {
    const g = createOnceGuard();
    const fn = vi.fn();
    g.run(fn);
    g.reset();
    g.run(fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('an async confirm stays spent while pending and after it resolves', async () => {
    const g = createOnceGuard();
    const fn = vi.fn(() => Promise.resolve());
    g.run(fn);
    g.run(fn);
    await Promise.resolve();
    g.run(fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('a rejected confirm gives the turn back', async () => {
    const g = createOnceGuard();
    const fn = vi.fn(() => Promise.reject(new Error('x')));
    g.run(fn);
    await new Promise((r) => setTimeout(r, 0));
    g.run(fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
