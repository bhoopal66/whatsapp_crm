/**
 * The worker thread that reads files people send us. Plain JavaScript on
 * purpose: node loads it from disk as it is, in `next dev`, under vitest
 * and in the standalone build, where next.config.ts copies this folder
 * and the two libraries it uses (`outputFileTracingIncludes`). So it
 * imports nothing from the app, and the app never imports it.
 *
 * One thread, one job. Answers `{ok: true, value}` or `{ok: false,
 * kind, name}`; never a message, which may quote the file.
 */
import { parentPort, workerData } from 'node:worker_threads';

import { installBudget } from './budget.mjs';

const OPS = {
  'pdf-pages': () => import('./pdf-pages.mjs'),
  'pdf-text': () => import('./pdf-text.mjs'),
  bundle: () => import('./bundle.mjs'),
};

const budget = installBudget(workerData.maxExternalBytes);
// pdf.js logs about broken files, and a warning may quote one.
for (const level of ['log', 'info', 'warn', 'error', 'debug'])
  console[level] = () => {};

try {
  const load = OPS[workerData.op];
  const op = await load();
  const value = await op.run(workerData.input);
  // A parser may have swallowed the refusal and carried on without.
  if (budget.exceeded) parentPort.postMessage({ ok: false, kind: 'memory' });
  else {
    const transfer =
      value?.bytes instanceof Uint8Array && value.bytes.byteOffset === 0
        ? [value.bytes.buffer]
        : [];
    parentPort.postMessage({ ok: true, value }, transfer);
  }
} catch (err) {
  parentPort.postMessage({
    ok: false,
    kind: budget.exceeded ? 'memory' : 'failed',
    name: err instanceof Error ? err.name : null,
  });
}
