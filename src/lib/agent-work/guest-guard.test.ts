import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

import { QUEUE_EXECUTABLE } from './catalogue';

// Phase 3's hard rule (docs/agents/agent-work.md): nothing an agent
// proposes or runs may reach a bank guest or a customer. So no module
// that implements a queue tool's handler (QUEUE_EXECUTABLE) may import
// the deal-room send path (`sendRoomMessage`, lib/deal-rooms/operations,
// or lib/deal-rooms/transcript) or a team-chat post path
// (lib/automations/team-chat-post, lib/chat/api, lib/automations/engine,
// or a `chat_post_*` RPC by name). The handler modules are found from the
// source, so a new queue tool's module is read without a change here.
// The modules a handler module imports from the app are read too, under
// the same rules, with one exception, by exact module name: phase 3b's
// Team notes poster (ALLOWED_POSTERS) may name chat_post_system_message,
// and nothing else of the list; it is itself held to every forbidden
// module.

const ROOT = process.cwd();
const LIB = join(ROOT, 'src/lib');

/** Module paths (repo-relative, no extension) no handler module imports. */
const FORBIDDEN_MODULES = [
  'src/lib/deal-rooms/operations',
  'src/lib/automations/team-chat-post',
  // postMessage (chat_post_message), the automation engine's system post
  // (chat_post_system_message) and the deal-room transcript's file insert.
  'src/lib/chat/api',
  'src/lib/automations/engine',
  'src/lib/deal-rooms/transcript',
];
/** Names that are the send or post itself, wherever they come from. */
const FORBIDDEN_NAMES = [/\bsendRoomMessage\b/, /\bchat_post_[a-z_]+/];
/**
 * A write straight into the group's own tables, which a guest reads: a
 * `.from('group_messages')` or `.from('deal_files')` chain that goes on
 * to insert, update, upsert or delete (to the end of the statement).
 */
const FORBIDDEN_TABLE_WRITES =
  /\.from\(\s*['"`](?:group_messages|deal_files)['"`]\s*\)[^;]*?\.(?:insert|update|upsert|delete)\s*\(/g;

/**
 * The one module (repo-relative, no extension) allowed to post, and the
 * one name it may use: a deal room's Team notes, which a bank guest never
 * reads, through the system post. Its own test refuses any channel that
 * is not that room's `deal_room` channel (team-notes.test.ts).
 */
const ALLOWED_POSTERS: ReadonlyMap<string, string> = new Map([
  ['src/lib/deal-room-summary/team-notes', 'chat_post_system_message'],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** Every module a source imports, re-exports or loads, as written. */
function specifiers(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(
    /\b(?:import|export)\s[^'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ))
    out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  return out;
}

/** A specifier as a repo-relative module path without extension. */
function resolved(file: string, spec: string): string | null {
  let p: string;
  if (spec.startsWith('@/')) p = posix.join('src', spec.slice(2));
  else if (spec.startsWith('.'))
    p = relative(ROOT, join(dirname(file), spec))
      .split('\\')
      .join('/');
  else return null;
  return p.replace(/\.(tsx?|jsx?)$/, '').replace(/\/index$/, '');
}

/** A file as a repo-relative module path without extension. */
const moduleOf = (file: string) =>
  relative(ROOT, file)
    .split('\\')
    .join('/')
    .replace(/\.(tsx?|jsx?)$/, '')
    .replace(/\/index$/, '');

/** What a module's source reaches that it must not. */
function guestViolations(file: string, src: string): string[] {
  const bad: string[] = [];
  for (const spec of specifiers(src)) {
    const p = resolved(file, spec);
    if (p && FORBIDDEN_MODULES.includes(p)) bad.push(`imports ${spec}`);
  }
  // The allowed poster, by its exact module name, may name its one post.
  const allowed = ALLOWED_POSTERS.get(moduleOf(file));
  for (const name of FORBIDDEN_NAMES) {
    for (const hit of src.matchAll(new RegExp(name.source, 'g')))
      if (hit[0] !== allowed) bad.push(`names ${hit[0]}`);
  }
  for (const hit of src.matchAll(FORBIDDEN_TABLE_WRITES))
    bad.push(`writes ${hit[0].replace(/\s+/g, ' ').slice(0, 60)}`);
  return bad;
}

/** The source file of an app module a file imports, if there is one. */
function importedFiles(file: string, src: string): string[] {
  const out: string[] = [];
  for (const spec of specifiers(src)) {
    const p = resolved(file, spec);
    if (!p) continue;
    const hit = ['.ts', '.tsx', '/index.ts', '/index.tsx']
      .map((ext) => join(ROOT, p + ext))
      .find((f) => existsSync(f));
    if (hit) out.push(hit);
  }
  return out;
}

/** The modules that define a handler for `tool` (`<tool>: async`). */
function handlerModules(): Map<string, string[]> {
  const files = sourceFiles(LIB).map((f) => ({
    f,
    src: readFileSync(f, 'utf8'),
  }));
  return new Map(
    QUEUE_EXECUTABLE.map((tool) => [
      tool,
      files
        .filter(({ src }) =>
          new RegExp(`^\\s*${tool}\\s*:\\s*async\\b`, 'm').test(src)
        )
        .map(({ f }) => f),
    ])
  );
}

describe('the guest guard', () => {
  const modules = handlerModules();

  it('finds the module of every queue tool’s handler', () => {
    for (const [tool, files] of modules)
      expect(
        files.length,
        `no handler module found for ${tool}`
      ).toBeGreaterThan(0);
    const found = [...new Set([...modules.values()].flat())].map((f) =>
      relative(ROOT, f)
    );
    expect(found).toContain('src/lib/case-assist/handlers.ts');
    expect(found).toContain('src/lib/deal-room-summary/handlers.ts');
    // Phase 4a's two task tools, one module.
    expect(modules.get('meeting_action_task')).toEqual([
      join(LIB, 'agent-work/tools/handlers.ts'),
    ]);
    expect(modules.get('flow_failure_task')).toEqual([
      join(LIB, 'agent-work/tools/handlers.ts'),
    ]);
  });

  it('no queue handler module, or app module it imports, imports a deal-room send or a team-chat post', () => {
    const handlers = [...new Set([...modules.values()].flat())];
    const files = new Set(handlers);
    for (const f of handlers)
      for (const g of importedFiles(f, readFileSync(f, 'utf8'))) files.add(g);
    // The poster is reached, and read, through the summary's handler.
    expect([...files].map(moduleOf)).toContain(
      'src/lib/deal-room-summary/team-notes'
    );
    // And the task tools' own modules, read through their handlers.
    expect([...files].map(moduleOf)).toEqual(
      expect.arrayContaining([
        'src/lib/agent-work/tools/task-text',
        'src/lib/agent-work/tools/tools',
        'src/lib/tasks/requests',
      ])
    );
    for (const f of files)
      expect(
        guestViolations(f, readFileSync(f, 'utf8')),
        relative(ROOT, f)
      ).toEqual([]);
  });

  it('allows only the Team notes poster, by exact name, and only its one post', () => {
    const poster = join(LIB, 'deal-room-summary/team-notes.ts');
    const post = "await db.rpc('chat_post_system_message', {});";
    expect(guestViolations(poster, post)).toEqual([]);
    // Any other post, or any forbidden module, is still refused there.
    for (const src of [
      "await db.rpc('chat_post_message', {});",
      "import { sendRoomMessage } from '@/lib/deal-rooms/operations';",
      "import { postMessage } from '@/lib/chat/api';",
      "import { runAutomations } from '@/lib/automations/engine';",
    ])
      expect(guestViolations(poster, src), src).not.toEqual([]);
    // A module of another name, even beside it, may not post.
    for (const other of [
      'deal-room-summary/handlers.ts',
      'deal-room-summary/team-notes-2.ts',
      'deal-room-summary/team.ts',
      'case-assist/team-notes.ts',
    ])
      expect(guestViolations(join(LIB, other), post), other).not.toEqual([]);
  });

  it('bites: each way in is caught', () => {
    const f = join(LIB, 'case-assist/handlers.ts');
    for (const src of [
      "import { sendRoomMessage } from '@/lib/deal-rooms/operations';",
      "import '@/lib/deal-rooms/operations';",
      "import { x } from '../deal-rooms/operations';",
      "export { x } from '@/lib/deal-rooms/operations';",
      "const o = await import('@/lib/deal-rooms/operations');",
      "import { clipTeamChatBody } from '@/lib/automations/team-chat-post';",
      "import { postMessage } from '@/lib/chat/api';",
      "import { runAutomations } from '@/lib/automations/engine';",
      "import { x } from '../deal-rooms/transcript';",
      "await db.rpc('chat_post_message', {});",
      "await db.rpc('chat_post_system_message', {});",
      "await admin.from('group_messages').insert({});",
      "await admin.from('deal_files').insert({});",
      "await admin\n  .from('group_messages')\n  .update({ body: 'x' })\n  .eq('id', id);",
      'await admin.from(`deal_files`).upsert(row);',
      "await admin.from('deal_files').select('id').eq('a', 1).delete();",
    ])
      expect(guestViolations(f, src), src).not.toEqual([]);
    // Reading the same tables is the summary's job.
    expect(
      guestViolations(
        f,
        "await a.from('group_messages').select('id'); await b.from('x').insert({});"
      )
    ).toEqual([]);
    // A module that only shares a prefix is not the send path.
    expect(
      guestViolations(f, "import { x } from '@/lib/deal-rooms/operations-ui';")
    ).toEqual([]);
  });
});
