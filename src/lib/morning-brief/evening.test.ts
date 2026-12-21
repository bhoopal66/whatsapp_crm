import { describe, expect, it } from 'vitest';

import {
  EVENING_PER_MEMBER,
  eveningLogText,
  eveningMessage,
  groupByMember,
  type EveningTask,
} from './evening';
import { BRIEF_MESSAGE_MAX } from './message';

const task = (over: Partial<EveningTask> = {}): EveningTask => ({
  task_id: 't',
  agent_id: 'u1',
  agent_name: 'Sara',
  title: 'Call back',
  contact_name: null,
  due_at: '2026-12-19T06:00:00Z',
  days_late: 0,
  ...over,
});

describe('groupByMember', () => {
  it("keeps a member's tasks together in the claim's order", () => {
    const groups = groupByMember([
      task({ task_id: 'a' }),
      task({ task_id: 'b' }),
      task({ task_id: 'c', agent_id: 'u2', agent_name: 'Yusuf' }),
    ]);
    expect(groups.map((g) => [g.name, g.tasks.length])).toEqual([
      ['Sara', 2],
      ['Yusuf', 1],
    ]);
  });

  it('keeps two members of the same name apart', () => {
    const groups = groupByMember([
      task({ agent_id: 'u1' }),
      task({ agent_id: 'u9' }),
    ]);
    expect(groups).toHaveLength(2);
  });
});

describe('eveningMessage', () => {
  it('lists each member with their open tasks and who is done', () => {
    const body = eveningMessage({
      firstName: 'Omar',
      tasks: [
        task({ title: 'Send the letter', contact_name: 'Fatima' }),
        task({ title: 'Chase the bank', days_late: 1 }),
        task({
          agent_id: 'u2',
          agent_name: 'Yusuf',
          title: 'Collect ID',
          days_late: 4,
        }),
      ],
      allDone: ['Aisha', 'Bilal'],
    });
    expect(body).toContain(
      "Hi Omar, your team's tasks still not done today: 3 tasks with 2 people."
    );
    expect(body).toContain('*Sara*: 2 tasks, 1 late');
    expect(body).toContain('• "Send the letter" (Fatima), due today');
    expect(body).toContain('• "Chase the bank", 1 day late');
    expect(body).toContain('*Yusuf*: 1 task, 1 late');
    expect(body).toContain('• "Collect ID", 4 days late');
    expect(body).toContain('Nothing left for today: Aisha, Bilal.');
  });

  it('greets with the name alone, whatever marks it was typed with', () => {
    const hi = (firstName: string) =>
      eveningMessage({ firstName, tasks: [task({})] }).split(',')[0];
    expect(hi('*Omar*')).toBe('Hi Omar');
    expect(hi('~_~')).toBe('Hi');
  });

  it('writes a few tasks per member and counts the rest', () => {
    const tasks = Array.from({ length: EVENING_PER_MEMBER + 3 }, (_, i) =>
      task({ task_id: `t${i}`, title: `Task ${i}` })
    );
    const body = eveningMessage({ firstName: null, tasks });
    expect(body.startsWith('Hi, ')).toBe(true);
    expect(body).toContain(`*Sara*: ${EVENING_PER_MEMBER + 3} tasks`);
    expect(body).toContain('…and 3 more.');
    expect(body).not.toContain(`Task ${EVENING_PER_MEMBER}"`);
  });

  it('fits one WhatsApp message and keeps every member', () => {
    const tasks = Array.from({ length: 30 }, (_, m) =>
      Array.from({ length: 6 }, (_, i) =>
        task({
          task_id: `t${m}-${i}`,
          agent_id: `u${m}`,
          agent_name: `Member ${m}`,
          title: 'x'.repeat(100),
        })
      )
    ).flat();
    const body = eveningMessage({ firstName: 'Omar', tasks });
    expect(body.length).toBeLessThanOrEqual(BRIEF_MESSAGE_MAX);
    expect(body).toContain('*Member 29*: 6 tasks');
  });

  it('fits a team too large for one line each, and says how many are left out', () => {
    const tasks = Array.from({ length: 150 }, (_, m) =>
      task({ task_id: `t${m}`, agent_id: `u${m}`, agent_name: `Member ${m}` })
    );
    const allDone = Array.from({ length: 40 }, (_, i) => `Finished ${i}`);
    const body = eveningMessage({ firstName: 'Omar', tasks, allDone });
    expect(body.length).toBeLessThanOrEqual(BRIEF_MESSAGE_MAX);
    expect(body).toContain('150 tasks with 150 people');
    expect(body).toMatch(/…and \d+ more people\./);
    expect(body).toContain('Nothing left for today: 40 people.');
  });

  it('keeps typed text on one line and out of the formatting', () => {
    const body = eveningMessage({
      firstName: 'Omar',
      tasks: [
        task({
          agent_name: 'Sara *S*',
          title: 'Call\nthe *bank*  again_',
          contact_name: 'Fatima ~Ali~',
        }),
      ],
      allDone: ['Aisha\nB'],
    });
    expect(body).toContain('*Sara S*: 1 task');
    expect(body).toContain('• "Call the bank again" (Fatima Ali), due today');
    expect(body).toContain('Nothing left for today: Aisha B.');
  });
});

describe('eveningLogText', () => {
  it('keeps counts only', () => {
    const text = eveningLogText(
      [task({ contact_name: 'Fatima' }), task({ agent_id: 'u2' })],
      'Office'
    );
    expect(text).toBe(
      'Team tasks not done: 2 open with 2 people (from Office)'
    );
    expect(text).not.toContain('Fatima');
    expect(text).not.toContain('Call back');
  });
});
