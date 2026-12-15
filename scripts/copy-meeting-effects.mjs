// Copies the MediaPipe runtime into public/ so it loads from our own
// origin. forVisionTasks(base) without useModule requests exactly these
// two; the *_module_* pair is never loaded. The folder is named after the
// package's version: the two files only work as a pair of one version,
// and a CDN or browser may keep either for a day (next.config.ts), so a
// new version needs a new address (ENGINE_VERSION in effects/processor.ts).
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = join(root, 'node_modules/@mediapipe/tasks-vision');
const from = join(pkg, 'wasm');
// Generated (gitignored): emptied first, so no older version is shipped.
const out = join(root, 'public/meeting-effects/wasm');
const files = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'];

const missing = files.filter((f) => !existsSync(join(from, f)));
if (missing.length) {
  console.error(`copy-meeting-effects: ${missing} missing in ${from}`);
  process.exit(1);
}
const { version } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
const to = join(out, version);
rmSync(out, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
for (const f of files) copyFileSync(join(from, f), join(to, f));
console.log(`copy-meeting-effects: copied ${files.length} files (${version})`);
