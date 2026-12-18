import { describe, expect, it } from 'vitest';

import { TOOLS } from '@/lib/ontology/system';

import {
  AGENT_SURFACES,
  CASE_QUEUE_TOOLS,
  QUEUE_EXECUTABLE,
  agentCatalogue,
  catalogueTool,
  isCaseQueueTool,
  isQueueTool,
} from './catalogue';
import { NEVER_AUTO } from './trust';

const names = () => agentCatalogue().map((t) => t.name);

describe('the agent tool catalogue', () => {
  it("is the assistant surfaces' tools of the ontology, each once", () => {
    const expected = AGENT_SURFACES.flatMap((s) =>
      TOOLS[s].map((t) => `${s}:${t.name}`)
    );
    expect(agentCatalogue().map((t) => `${t.surface}:${t.name}`)).toEqual(
      expected
    );
    expect(new Set(names()).size).toBe(names().length);
  });

  it('carries each tool as the ontology lists it', () => {
    for (const t of agentCatalogue()) {
      const src = TOOLS[t.surface].find((x) => x.name === t.name)!;
      expect(t.effect).toBe(src.effect);
      expect([...t.concepts]).toEqual(src.concepts);
      expect(t.risk).toBe(src.risk ?? 'DANGEROUS');
    }
  });

  it('every QUEUE_EXECUTABLE tool is a WRITE in the catalogue, and only those run', () => {
    for (const name of QUEUE_EXECUTABLE) {
      const t = catalogueTool(name);
      expect(t, name).not.toBeNull();
      expect(t).toMatchObject({
        effect: 'write',
        risk: 'WRITE',
        queueExecutable: true,
      });
      // A case action is the case Assistant's; the deal room summary and
      // phase 4a's task tools are their own surfaces', and nothing else
      // runs from the queue.
      expect(t!.surface, name).toBe(
        (CASE_QUEUE_TOOLS as readonly string[]).includes(name)
          ? 'case_assistant'
          : name === 'deal_room_summarise'
            ? 'deal_room_summary'
            : 'agent_tasks'
      );
      expect(isQueueTool(name)).toBe(true);
      expect(isCaseQueueTool(name)).toBe(t!.surface === 'case_assistant');
    }
    expect(catalogueTool('deal_room_summarise')).toMatchObject({
      surface: 'deal_room_summary',
      queueExecutable: true,
    });
    expect(isCaseQueueTool('deal_room_summarise')).toBe(false);
    for (const name of ['meeting_action_task', 'flow_failure_task']) {
      expect(catalogueTool(name)).toMatchObject({
        surface: 'agent_tasks',
        effect: 'write',
        risk: 'WRITE',
        queueExecutable: true,
      });
      expect(isCaseQueueTool(name)).toBe(false);
    }
    expect(
      agentCatalogue()
        .filter((t) => t.queueExecutable)
        .map((t) => t.name)
        .sort()
    ).toEqual([...QUEUE_EXECUTABLE].sort());
  });

  it('holds no NEVER_AUTO tool and nothing DANGEROUS', () => {
    // What holds today: NEVER_AUTO is the registry's DANGEROUS defaults
    // plus send_message, and none of them is an assistant tool (the MCP
    // server's send_message is an API client's, not an agent tool). If
    // one is ever added, it must be DANGEROUS or a send, never 'auto'.
    for (const name of NEVER_AUTO) {
      const t = catalogueTool(name);
      if (t) expect(t.risk === 'DANGEROUS' || /send/.test(t.name)).toBe(true);
    }
    expect(names().filter((n) => NEVER_AUTO.includes(n))).toEqual([]);
    expect(agentCatalogue().filter((t) => t.risk === 'DANGEROUS')).toEqual([]);
  });

  it('refuses an unknown name', () => {
    for (const name of [
      'nope',
      'send_message',
      'send_broadcast',
      'Case_add_note',
      '',
      undefined,
      null,
      42,
    ]) {
      expect(catalogueTool(name)).toBeNull();
      expect(isQueueTool(name)).toBe(false);
    }
    // Known, but not executable in the queue.
    expect(catalogueTool('case_read')).not.toBeNull();
    expect(isQueueTool('case_read')).toBe(false);
    expect(isQueueTool('chat_add_note')).toBe(false);
  });
});
