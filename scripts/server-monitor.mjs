#!/usr/bin/env node
// Server monitor collector: samples the host (CPU, memory, volumes,
// containers, the WhatsApp gateway's browsers) and writes one snapshot
// file that Settings -> Server monitor reads. Its own root systemd service
// (scripts/systemd/wacrm-server-monitor.service), never the Next.js app:
// the app gets no host access, only the file. It never spawns a process,
// never opens a socket and writes nothing but the snapshot and its .tmp.
// All logic is in src/lib/server-monitor/collector.ts, which plain
// Node >= 22.18 loads with type stripping; the hook below resolves the
// src imports it makes. No npm package is loaded.
//
//   node scripts/server-monitor.mjs           # run until SIGTERM
//   node scripts/server-monitor.mjs --once    # one snapshot; exit 1 if not written
//
// Exit 2: invalid configuration.

import { registerHooks } from 'node:module';
import { extname } from 'node:path';

// The repo's package.json has no "type", so Node warns on every start
// that it re-parsed the .ts module as ESM. Drop that one warning (the
// default printer is a 'warning' listener), keep every other, then
// load the module.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.code !== 'MODULE_TYPELESS_PACKAGE_JSON')
    console.error(String(w.stack || w));
});

// Node has no `@/` alias and wants file extensions; src has the first
// and not the second. Only for src's own imports.
const SRC = new URL('../src/', import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/'))
      return nextResolve(
        new URL(`${specifier.slice(2)}.ts`, SRC).href,
        context
      );
    if (
      /^\.{1,2}\//.test(specifier) &&
      extname(specifier) === '' &&
      context.parentURL?.startsWith(SRC.href)
    )
      return nextResolve(`${specifier}.ts`, context);
    return nextResolve(specifier, context);
  },
});

const { loadConfig, nodeIo, runOnce, startMonitor } =
  await import('../src/lib/server-monitor/collector.ts');

const config = loadConfig(process.env);
if ('error' in config) {
  console.error(`[server-monitor] ${config.error}`);
  process.exit(2);
}

if (process.argv.includes('--once')) {
  const written = await runOnce(config, nodeIo);
  process.exit(written ? 0 : 1);
}

const monitor = startMonitor(config, nodeIo);
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    monitor.stop();
    process.exit(0);
  });
}
