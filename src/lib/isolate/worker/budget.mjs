/**
 * The memory a parser may take outside the V8 heap. A worker's
 * `resourceLimits` do not count ArrayBuffers, and that is where a
 * decompression bomb lands (pdf-lib, pdf.js, pako and UPNG all inflate
 * into typed arrays). So every buffer this thread makes is measured
 * against what it holds now, and what a DecompressionStream puts out is
 * counted too. Over the budget throws MemoryBudgetError, for good: a
 * parser that swallows the first one gets no further.
 *
 * Install before loading any library. One job per thread, so nothing is
 * ever put back.
 */
const STEP = 1024 * 1024;

export class MemoryBudgetError extends Error {
  constructor() {
    super('memory budget exceeded');
    this.name = 'MemoryBudgetError';
  }
}

export function installBudget(maxExternalBytes) {
  const state = { exceeded: false };
  let sinceMeasured = 0;
  const spend = (bytes) => {
    if (state.exceeded) throw new MemoryBudgetError();
    if (!(bytes > 0)) return;
    sinceMeasured += bytes;
    if (sinceMeasured < STEP) return;
    if (process.memoryUsage().arrayBuffers + bytes > maxExternalBytes) {
      state.exceeded = true;
      throw new MemoryBudgetError();
    }
    sinceMeasured = 0;
  };

  const wrap = (name, bytesPerItem) => {
    const Real = globalThis[name];
    globalThis[name] = new Proxy(Real, {
      construct(target, args, newTarget) {
        const a = args[0];
        if (typeof a === 'number') spend(a * bytesPerItem);
        // A view of a buffer takes nothing; a copy of a list does.
        else if (
          a &&
          bytesPerItem &&
          !(a instanceof RealArrayBuffer) &&
          typeof a.length === 'number'
        )
          spend(a.length * bytesPerItem);
        return Reflect.construct(
          target,
          args,
          newTarget === globalThis[name] ? target : newTarget
        );
      },
    });
  };
  const RealArrayBuffer = globalThis.ArrayBuffer;
  for (const name of [
    'Int8Array',
    'Uint8Array',
    'Uint8ClampedArray',
    'Int16Array',
    'Uint16Array',
    'Int32Array',
    'Uint32Array',
    'Float32Array',
    'Float64Array',
    'BigInt64Array',
    'BigUint64Array',
  ])
    wrap(name, globalThis[name].BYTES_PER_ELEMENT);
  wrap('ArrayBuffer', 1);

  const RealStream = globalThis.DecompressionStream;
  let inflated = 0;
  globalThis.DecompressionStream = class {
    constructor(format) {
      const real = new RealStream(format);
      const counted = new TransformStream({
        transform(chunk, controller) {
          inflated += chunk.byteLength;
          if (inflated > maxExternalBytes) {
            state.exceeded = true;
            throw new MemoryBudgetError();
          }
          controller.enqueue(chunk);
        },
      });
      this.writable = real.writable;
      this.readable = real.readable.pipeThrough(counted);
    }
  };
  return state;
}
