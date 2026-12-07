import { describe, expect, it, vi } from 'vitest';

import { createImportSession } from './import-session';

const P = { contactId: 'contact-1', importId: 'import-1' };

function setup() {
  const requestCancel = vi.fn();
  const page = new EventTarget();
  const session = createImportSession({ requestCancel, page });
  return { requestCancel, page, session };
}

describe('the /start rule', () => {
  it('a thrown /start (no response) cancels the import', async () => {
    const { requestCancel, session } = setup();
    session.begin();
    session.created(P);
    await expect(
      session.start(() => Promise.reject(new TypeError('Failed to fetch')))
    ).rejects.toThrow('Failed to fetch');
    expect(requestCancel).toHaveBeenCalledTimes(1);
    expect(requestCancel).toHaveBeenCalledWith(P);
  });

  it('a 2xx answer hands the import over: no cancel, now or later', async () => {
    const { requestCancel, page, session } = setup();
    session.begin();
    session.created(P);
    const res = await session.start(async () => ({ ok: true, status: 200 }));
    expect(res.status).toBe(200);
    // Nothing pending is left for unmount or the page to cancel.
    session.abandon('unmount');
    page.dispatchEvent(new Event('pagehide'));
    expect(requestCancel).not.toHaveBeenCalled();
  });

  it.each([409, 500, 502, 524, 403, 404, 503])(
    'an answer that is not a success (%i) cancels the import once',
    async (status) => {
      const { requestCancel, page, session } = setup();
      session.begin();
      session.created(P);
      const res = await session.start(async () => ({ ok: false, status }));
      expect(res.status).toBe(status);
      expect(requestCancel).toHaveBeenCalledTimes(1);
      expect(requestCancel).toHaveBeenCalledWith(P);
      // Once: nothing pending is left for unmount or the page.
      session.abandon('unmount');
      page.dispatchEvent(new Event('pagehide'));
      expect(requestCancel).toHaveBeenCalledTimes(1);
    }
  );

  it('while /start is out, only the page going away cancels', async () => {
    const { requestCancel, page, session } = setup();
    session.begin();
    session.created(P);
    let answer!: (v: { ok: boolean; status: number }) => void;
    const res = session.start(
      () => new Promise<{ ok: boolean; status: number }>((r) => (answer = r))
    );
    expect(session.phase).toBe('starting');
    session.abandon('user');
    session.abandon('unmount');
    expect(requestCancel).not.toHaveBeenCalled();
    page.dispatchEvent(new Event('pagehide'));
    expect(requestCancel).toHaveBeenCalledTimes(1);
    answer({ ok: true, status: 200 });
    await res;
    expect(requestCancel).toHaveBeenCalledTimes(1);
  });
});

describe('abandoning an upload', () => {
  it('Cancel aborts the run and cancels exactly once, however many follow', () => {
    const { requestCancel, page, session } = setup();
    const signal = session.begin()!;
    session.created(P);
    session.abandon('user');
    expect(signal.aborted).toBe(true);
    // The aborted upload's own failure path, then unmount, then the page.
    session.uploadFailed();
    session.abandon('unmount');
    page.dispatchEvent(new Event('pagehide'));
    expect(requestCancel).toHaveBeenCalledTimes(1);
    expect(requestCancel).toHaveBeenCalledWith(P);
  });

  it('pagehide during an upload aborts it and cancels once', () => {
    const { requestCancel, page, session } = setup();
    const signal = session.begin()!;
    session.created(P);
    page.dispatchEvent(new Event('pagehide'));
    expect(signal.aborted).toBe(true);
    session.abandon('unmount');
    expect(requestCancel).toHaveBeenCalledTimes(1);
  });

  it('abandoned before the create answered: the late import is cancelled', () => {
    const { requestCancel, session } = setup();
    session.begin();
    session.abandon('user');
    expect(requestCancel).not.toHaveBeenCalled();
    session.created(P);
    expect(requestCancel).toHaveBeenCalledTimes(1);
    expect(requestCancel).toHaveBeenCalledWith(P);
  });

  it('a failed upload cancels once', () => {
    const { requestCancel, session } = setup();
    session.begin();
    session.created(P);
    session.uploadFailed();
    session.abandon('unmount');
    expect(requestCancel).toHaveBeenCalledTimes(1);
  });
});

describe('the pagehide listener', () => {
  it('is on the page only while a run is going', () => {
    const { requestCancel, page, session } = setup();
    page.dispatchEvent(new Event('pagehide'));
    session.begin();
    session.created(P);
    session.finish();
    page.dispatchEvent(new Event('pagehide'));
    expect(requestCancel).not.toHaveBeenCalled();
  });
});

describe('double submit', () => {
  it('a second begin during any phase gets no run', async () => {
    const { session } = setup();
    expect(session.begin()).not.toBeNull();
    expect(session.begin()).toBeNull(); // creating / uploading
    session.created(P);
    session.abandon('user');
    expect(session.begin()).toBeNull(); // given up, still unwinding
    session.finish();
    expect(session.phase).toBe('idle');
    expect(session.begin()).not.toBeNull();
    session.created(P);
    const res = session.start(async () => ({ ok: true, status: 200 }));
    expect(session.begin()).toBeNull(); // starting
    await res;
    expect(session.begin()).toBeNull(); // answered, not yet finished
  });
});
