import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { API_SCOPES } from '../api-keys/scopes';
import { ACCOUNT_ROLES } from '../auth/roles';
import { CALL_ASSIST_TOOL_SPECS } from '../call-assist/tools';
import { CASE_ASSIST_TOOL_SPECS } from '../case-assist/tools';
import { AGENT_TASK_TOOL_SPECS } from '../agent-work/tools/tools';
import { CHAT_ASSIST_TOOL_SPECS } from '../chat-assist/tools';
import { DEAL_ROOM_SUMMARY_TOOL_SPECS } from '../deal-room-summary/tools';
import { STAFF_ASSIST_TOOL_SPECS } from '../staff-assist/tools';
import { WEBHOOK_EVENTS } from '../webhooks/events';
import { ACTORS, EVENTS, SCOPES, TOOLS, type ToolSurface } from './system';

/**
 * `system.ts` describes the app's tool lists, events, scopes and roles by
 * hand. These checks fail when one of them drifts from the code it
 * describes, so the ontology an agent reads stays true.
 */

const ROOT = process.cwd();
const names = (s: ToolSurface) => TOOLS[s].map((t) => t.name).sort();

/** Tool names a separate package registers, read from its source text. */
function registered(dir: string, pattern: RegExp): string[] {
  const out: string[] = [];
  for (const file of dir.split(',')) {
    const src = readFileSync(join(ROOT, file), 'utf8');
    for (const m of src.matchAll(pattern)) out.push(m[1]);
  }
  return out.sort();
}

describe('ontology system layer', () => {
  it('lists every role of the role ladder as an actor', () => {
    const roles = ACTORS.filter((a) => a.kind === 'role').map((a) => a.id);
    expect([...roles].sort()).toEqual([...ACCOUNT_ROLES].sort());
  });

  it.each([
    ['staff_assistant', STAFF_ASSIST_TOOL_SPECS],
    ['inbox_assistant', CHAT_ASSIST_TOOL_SPECS],
    ['case_assistant', CASE_ASSIST_TOOL_SPECS],
    ['call_assistant', CALL_ASSIST_TOOL_SPECS],
    ['deal_room_summary', DEAL_ROOM_SUMMARY_TOOL_SPECS],
    ['agent_tasks', AGENT_TASK_TOOL_SPECS],
  ] as const)('matches the %s registry, risk included', (surface, specs) => {
    const want = Object.entries(specs)
      .map(([name, spec]) => [name, spec.risk])
      .sort();
    const have = TOOLS[surface].map((t) => [t.name, t.risk]).sort();
    expect(have).toEqual(want);
    for (const t of TOOLS[surface]) {
      expect(t.effect === 'read', t.name).toBe(t.risk === 'READ');
    }
  });

  it('matches the MCP server tools', () => {
    const files = [
      'mcp-server/src/tools/read.ts',
      'mcp-server/src/tools/write.ts',
      'mcp-server/src/tools/broadcast.ts',
    ].join(',');
    expect(names('mcp_server')).toEqual(
      registered(files, /registerTool\(\s*'([a-z_]+)'/g)
    );
  });

  it("matches the Copilot's allowed operations", () => {
    const src = readFileSync(
      join(ROOT, 'copilot/agent/lib/taamul-spec.ts'),
      'utf8'
    );
    const list = /READ_OPERATIONS = \[([^\]]*)\]/.exec(src)?.[1] ?? '';
    const ops = [...list.matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]).sort();
    expect(ops.length).toBeGreaterThan(0);
    expect(names('copilot')).toEqual(ops);
    expect(TOOLS.copilot.every((t) => t.effect === 'read')).toBe(true);
  });

  it('describes every webhook event, and only those', () => {
    expect(EVENTS.map((e) => e.name).sort()).toEqual(
      [...WEBHOOK_EVENTS].sort()
    );
  });

  it('maps every public API scope to concepts', () => {
    expect(Object.keys(SCOPES).sort()).toEqual([...API_SCOPES].sort());
  });
});
