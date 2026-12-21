/**
 * The team leader's evening task list (460, bhoopal 2026-12-19): at the
 * workspace's evening time (17:00 by default) each team leader gets one
 * WhatsApp listing their team's tasks still open that were due by the end
 * of the day, grouped by team member. `morning_brief_evening_claim`
 * decides who and which tasks; this file writes the message (pure) and
 * runs the sends. The log keeps only the counts: the message names
 * customers.
 *
 * Server-only for `runEveningLists`; `admin` is the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  runClaimedSends,
  type LeaderDeps,
  type LeaderRunResult,
} from './leader';
import { BRIEF_MESSAGE_MAX } from './message';
import { firstName } from './send-log';

/** One open task as `morning_brief_evening_claim` hands it out. */
export interface EveningTask {
  task_id: string;
  agent_id: string;
  agent_name: string;
  title: string;
  contact_name: string | null;
  due_at: string;
  /** Workspace days since the due day: 0 is due today. */
  days_late: number;
}

export interface EveningClaim {
  send_id: string;
  account_id: string;
  user_id: string;
  full_name: string | null;
  /** Null: no number; nothing is sent, the row says why. */
  phone: string | null;
  local_date: string;
  time_zone: string;
  /** A member's tasks together, members by name. */
  tasks: EveningTask[];
  /** The rest of the team: nothing left for today. */
  all_done: string[];
}

/** Tasks written out for one member; the rest are counted. */
export const EVENING_PER_MEMBER = 5;

/**
 * Text typed by a person, on one line: a line break or one of WhatsApp's
 * formatting marks in a title would break up the list.
 */
const plain = (text: string) =>
  text
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

interface Member {
  name: string;
  tasks: EveningTask[];
}

/** The claim's tasks by member, in the claim's order. */
export function groupByMember(tasks: readonly EveningTask[]): Member[] {
  const out = new Map<string, Member>();
  for (const k of tasks) {
    let m = out.get(k.agent_id);
    if (!m) {
      m = { name: k.agent_name, tasks: [] };
      out.set(k.agent_id, m);
    }
    m.tasks.push(k);
  }
  return [...out.values()];
}

function when(daysLate: number): string {
  if (daysLate <= 0) return 'due today';
  return daysLate === 1 ? '1 day late' : `${daysLate} days late`;
}

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

export function eveningMessage(args: {
  firstName: string | null;
  tasks: readonly EveningTask[];
  allDone?: readonly string[];
}): string {
  const members = groupByMember(args.tasks);
  const allDone = args.allDone ?? [];
  const first = plain(args.firstName ?? '');
  const hi = first ? `Hi ${first}` : 'Hi';
  const total = args.tasks.length;

  const build = (perMember: number, people: number, named: boolean) => {
    const out = [
      `${hi}, your team's tasks still not done today: ${plural(total, 'task', 'tasks')} with ${plural(members.length, 'person', 'people')}.`,
    ];
    for (const m of members.slice(0, people)) {
      const late = m.tasks.filter((k) => k.days_late > 0).length;
      const head = late > 0 ? `, ${late} late` : '';
      out.push(
        '',
        `*${plain(m.name)}*: ${plural(m.tasks.length, 'task', 'tasks')}${head}`
      );
      for (const k of m.tasks.slice(0, perMember)) {
        const who = k.contact_name ? ` (${plain(k.contact_name)})` : '';
        out.push(`• "${plain(k.title)}"${who}, ${when(k.days_late)}`);
      }
      if (m.tasks.length > perMember)
        out.push(`…and ${m.tasks.length - perMember} more.`);
    }
    if (members.length > people)
      out.push(
        '',
        `…and ${plural(members.length - people, 'more person', 'more people')}.`
      );
    if (allDone.length > 0)
      out.push(
        '',
        named
          ? `Nothing left for today: ${allDone.map(plain).join(', ')}.`
          : `Nothing left for today: ${plural(allDone.length, 'person', 'people')}.`
      );
    out.push('', 'Please check in with them before tomorrow.');
    return out.join('\n');
  };

  let perMember = EVENING_PER_MEMBER;
  let people = members.length;
  let body = build(perMember, people, true);
  // Fewer lines per person until it fits. A team too large even for one
  // line each loses the names of those who are done, then the last people.
  while (body.length > BRIEF_MESSAGE_MAX && perMember > 0) {
    perMember -= 1;
    body = build(perMember, people, true);
  }
  if (body.length > BRIEF_MESSAGE_MAX) body = build(0, people, false);
  while (body.length > BRIEF_MESSAGE_MAX && people > 1) {
    people -= 1;
    body = build(0, people, false);
  }
  return body;
}

/** What the log keeps: counts only, never a name or a title. */
export function eveningLogText(
  tasks: readonly EveningTask[],
  from: string
): string {
  const people = groupByMember(tasks).length;
  const what = `Team tasks not done: ${tasks.length} open with ${people} ${people === 1 ? 'person' : 'people'}`;
  return from ? `${what} (from ${from})` : what;
}

export async function runEveningLists(
  admin: SupabaseClient,
  deps: LeaderDeps
): Promise<LeaderRunResult> {
  return runClaimedSends<EveningClaim>(admin, deps, {
    rpc: 'morning_brief_evening_claim',
    key: 'morning_brief_evening',
    message: (claim) =>
      eveningMessage({
        firstName: firstName(claim.full_name),
        tasks: claim.tasks,
        allDone: claim.all_done ?? [],
      }),
    logText: (claim, from) => eveningLogText(claim.tasks, from),
  });
}
