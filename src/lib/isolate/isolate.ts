/**
 * Reads a file a person sent us in a worker thread of its own, never on
 * the event loop every user shares: a 1 KB PDF can ask its parser for 2^45
 * steps, and a small stream can inflate to gigabytes. The thread has a
 * heap limit, a buffer budget (worker/budget.mjs) and a wall clock; when
 * one is passed it is stopped and the caller gets an IsolateError, so a
 * file that cannot be read is an answer and never an outage.
 *
 * The thread's code is plain .mjs in `worker/`, loaded from disk. A new
 * thread per job (about 100 ms): nothing of one customer's file is left
 * for the next, and stopping one is always safe.
 *
 * `kind` says whose fault it was. `timeout`, `memory`, `failed` and
 * `too_large` are the file's. `busy` and `unavailable` are ours and say
 * nothing about the file.
 */
import path from 'node:path';
import { Worker, type WorkerOptions } from 'node:worker_threads';

const MIB = 1024 * 1024;

export type IsolateKind =
  'timeout' | 'memory' | 'failed' | 'too_large' | 'busy' | 'unavailable';

export class IsolateError extends Error {
  constructor(readonly kind: IsolateKind) {
    super(`isolated read: ${kind}`);
    this.name = 'IsolateError';
  }
  /** Ours, not the file's: try again, and judge nothing. */
  get ours(): boolean {
    return this.kind === 'busy' || this.kind === 'unavailable';
  }
}

export interface Limits {
  timeoutMs: number;
  /** V8 heap of the thread. */
  heapMb: number;
  /** Buffers the thread may hold, its input included. */
  externalMb: number;
  /** The input, before a thread is started. */
  maxInputBytes: number;
}

interface LaneOptions {
  concurrency: number;
  maxQueue: number;
  maxWaitMs: number;
}

/** A bounded number of threads, and a bounded line in front of them. */
export function createLane({ concurrency, maxQueue, maxWaitMs }: LaneOptions) {
  let running = 0;
  const waiting: (() => void)[] = [];

  async function enter(): Promise<void> {
    if (running < concurrency) {
      running += 1;
      return;
    }
    if (waiting.length >= maxQueue) throw new IsolateError('busy');
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(go), 1);
        reject(new IsolateError('busy'));
      }, maxWaitMs);
      waiting.push(go);
    });
  }
  function leave(): void {
    const next = waiting.shift();
    // The place is handed on, so `running` stays as it is.
    if (next) next();
    else running -= 1;
  }

  return async function run<T>(
    op: string,
    input: Record<string, unknown>,
    limits: Limits
  ): Promise<T> {
    if (byteLengths(input) > limits.maxInputBytes)
      throw new IsolateError('too_large');
    await enter();
    try {
      return await runWorker<T>(op, input, limits);
    } finally {
      leave();
    }
  };
}

/** Every byte array of `input`, as deep as the ops put them. */
function byteLengths(v: unknown): number {
  if (v instanceof Uint8Array) return v.byteLength;
  if (Array.isArray(v)) return v.reduce((n, x) => n + byteLengths(x), 0);
  if (v && typeof v === 'object')
    return Object.values(v).reduce((n: number, x) => n + byteLengths(x), 0);
  return 0;
}

/**
 * The same value with its own copy of every byte array, each listed for
 * transfer: the caller keeps its bytes, and cloning a view would send the
 * whole buffer behind it.
 */
function detach(v: unknown, buffers: ArrayBuffer[]): unknown {
  if (v instanceof Uint8Array) {
    const copy = new Uint8Array(v);
    buffers.push(copy.buffer);
    return copy;
  }
  if (Array.isArray(v)) return v.map((x) => detach(x, buffers));
  if (v && typeof v === 'object' && !(v instanceof Date))
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, detach(x, buffers)])
    );
  return v;
}

type Answer =
  { ok: true; value: unknown } | { ok: false; kind: 'memory' | 'failed' };

/** server.js runs in the standalone folder, next dev and vitest in the repo. */
const workerFile = () =>
  path.join(process.cwd(), 'src', 'lib', 'isolate', 'worker', 'main.mjs');

function runWorker<T>(
  op: string,
  input: Record<string, unknown>,
  limits: Limits
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const buffers: ArrayBuffer[] = [];
    let worker: Worker;
    try {
      const options: WorkerOptions = {
        workerData: {
          op,
          input: detach(input, buffers),
          maxExternalBytes: limits.externalMb * MIB,
        },
        transferList: buffers,
        // No flags and no secrets of the app: the parser needs neither.
        execArgv: [],
        env: {},
        stdin: false,
        stdout: true,
        stderr: true,
        resourceLimits: {
          maxOldGenerationSizeMb: limits.heapMb,
          maxYoungGenerationSizeMb: 32,
          codeRangeSizeMb: 32,
        },
      };
      // Not `new Worker(...)`: Turbopack bundles the file that names (and
      // the libraries in it) into a chunk of its own, with its own idea of
      // where the parsers are. Built this way it stays a path on disk.
      worker = Reflect.construct(Worker, [workerFile(), options]);
    } catch (err) {
      console.error(
        `[isolate] no thread for ${op} (${err instanceof Error ? err.name : '-'})`
      );
      reject(new IsolateError('unavailable'));
      return;
    }
    let online = false;
    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The place in the lane is free only once the thread is gone.
      void worker.terminate().then(done, done);
    };
    const refuse = (kind: IsolateKind) =>
      settle(() => {
        // A file that is merely broken is everyday. Never the file, its
        // name or a parser's message.
        if (kind !== 'failed') console.error(`[isolate] ${op}: ${kind}`);
        reject(new IsolateError(kind));
      });
    const timer = setTimeout(
      () => refuse(online ? 'timeout' : 'unavailable'),
      limits.timeoutMs
    );
    worker.once('online', () => {
      online = true;
    });
    worker.once('message', (a: Answer) => {
      if (a.ok) settle(() => resolve(a.value as T));
      else refuse(a.kind);
    });
    worker.once('error', (err: Error & { code?: string }) => {
      if (err.code === 'ERR_WORKER_OUT_OF_MEMORY') refuse('memory');
      // The thread's own code or a library is missing: nothing was read.
      else if (
        err.code === 'ERR_MODULE_NOT_FOUND' ||
        err.code === 'MODULE_NOT_FOUND' ||
        !online
      )
        refuse('unavailable');
      else refuse('failed');
    });
    worker.once('exit', () => refuse('failed'));
  });
}

/** One file at a time: the checks and the text of a document. */
export const runIsolated = createLane({
  concurrency: 2,
  maxQueue: 40,
  maxWaitMs: 30_000,
});

/** A whole case file: large, so one at a time and out of the others' way. */
export const runIsolatedBuild = createLane({
  concurrency: 1,
  maxQueue: 10,
  maxWaitMs: 60_000,
});
