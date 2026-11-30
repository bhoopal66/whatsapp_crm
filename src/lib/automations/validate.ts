import type { AutomationTriggerType } from '@/types';
import { validateInteractivePayload } from '@/lib/whatsapp/interactive';
import { MAX_RUN_STEPS, MAX_RUN_WEBHOOKS } from './limits';
import { isConditionContactField } from './contact-fields';
import { TRIGGER_META, triggerRuns } from './trigger-meta';
import { TEAM_CHAT_BODY_MAX } from './team-chat-post';
import { firesAtMostOnceADay, isValidTimeZone, parseCron } from './time-based';
import { validateIntentTriggerConfig } from '@/lib/insights/meaning-config';

// ------------------------------------------------------------
// Pre-flight config validation for automations about to be activated.
//
// Activating a broken automation (e.g. a send_template step with no
// template name) used to succeed silently — every trigger then produced
// a failed log row with a cryptic runtime message, and
// users often didn't notice until reviewing logs. This module lets
// the API refuse activation with a useful 400 response instead.
//
// The rules here mirror the runtime checks in engine.ts's runStep;
// they're the same invariants, enforced one step earlier so failures
// surface at save time.
// ------------------------------------------------------------

export interface ValidationIssue {
  /** Dot-path for the UI to highlight; stable enough to build a table. */
  path: string;
  message: string;
  /** Names the message in the builder's own language (`limits.*`). */
  code?: 'too_many_steps' | 'too_many_webhooks' | 'schedule_more_than_daily';
}

/** Every trigger the engine dispatches. TRIGGER_META is a
 *  Record<AutomationTriggerType, …>, so a trigger added to the union
 *  cannot be left out of it, or of this list. */
const KNOWN_TRIGGER_TYPES: ReadonlySet<string> = new Set(
  Object.keys(TRIGGER_META)
);

/** Condition subjects that read contact tags, retired with them. The
 *  engine evaluates one as false, silently taking the "no" branch, so
 *  it must not be saved active. Mirrors the engine's own set. */
const RETIRED_CONDITION_SUBJECTS: ReadonlySet<string> = new Set([
  'tag_presence',
]);

interface StepLike {
  step_type: string;
  step_config: Record<string, unknown>;
  branches?: { yes?: StepLike[]; no?: StepLike[] };
}

export function validateStepsForActivation(
  steps: StepLike[]
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!Array.isArray(steps) || steps.length === 0) {
    issues.push({
      path: 'steps',
      message: 'active automations need at least one step',
    });
    return issues;
  }
  walk(steps, '', issues);
  if (longestRun(steps, () => true) > MAX_RUN_STEPS) {
    issues.push({
      path: 'steps',
      code: 'too_many_steps',
      message: `an automation may take at most ${MAX_RUN_STEPS} steps in one run`,
    });
  }
  if (
    longestRun(steps, (s) => s.step_type === 'send_webhook') > MAX_RUN_WEBHOOKS
  ) {
    issues.push({
      path: 'steps',
      code: 'too_many_webhooks',
      message: `an automation may call at most ${MAX_RUN_WEBHOOKS} webhooks in one run`,
    });
  }
  return issues;
}

/** The most counted steps one run can take: a condition takes one branch. */
function longestRun(
  steps: StepLike[],
  counts: (s: StepLike) => boolean
): number {
  return steps.reduce((sum, s) => {
    const { yes = [], no = [] } = s.branches ?? {};
    const inside =
      s.step_type === 'condition'
        ? Math.max(longestRun(yes ?? [], counts), longestRun(no ?? [], counts))
        : 0;
    return sum + (counts(s) ? 1 : 0) + inside;
  }, 0);
}

function walk(
  steps: StepLike[],
  prefix: string,
  issues: ValidationIssue[]
): void {
  steps.forEach((s, i) => {
    const path = `${prefix}steps[${i}]`;
    validateOne(s, path, issues);
    if (s.step_type === 'condition' && s.branches) {
      if (s.branches.yes) walk(s.branches.yes, `${path}.yes.`, issues);
      if (s.branches.no) walk(s.branches.no, `${path}.no.`, issues);
    }
  });
}

function validateOne(
  step: StepLike,
  path: string,
  issues: ValidationIssue[]
): void {
  const c = step.step_config ?? {};
  switch (step.step_type) {
    case 'send_message':
      if (!nonEmpty(c.text)) {
        issues.push({
          path: `${path}.text`,
          message: 'message text is required',
        });
      }
      break;
    case 'send_buttons':
    case 'send_list': {
      // The whole step_config IS the interactive payload; validate it
      // against Meta's limits (same check the engine runs before send).
      const result = validateInteractivePayload(c);
      if (!result.ok) {
        issues.push({ path: `${path}.interactive`, message: result.error });
      }
      break;
    }
    case 'send_template':
      if (!nonEmpty(c.template_name)) {
        issues.push({
          path: `${path}.template_name`,
          message: 'template name is required',
        });
      }
      break;
    case 'set_chat_tag':
      // null is "No tag" (clears the chat's tags); anything else must be
      // a picked tag.
      if (c.chat_tag_id !== null && !nonEmpty(c.chat_tag_id)) {
        issues.push({
          path: `${path}.chat_tag_id`,
          message: 'chat tag is required',
        });
      } else if (c.chat_tag_id === null && nonEmpty(c.chat_sub_tag_id)) {
        issues.push({
          path: `${path}.chat_sub_tag_id`,
          message: 'a sub-tag needs its main tag',
        });
      }
      break;
    case 'assign_conversation':
      if (c.mode === 'specific' && !nonEmpty(c.agent_id)) {
        issues.push({
          path: `${path}.agent_id`,
          message: 'agent is required when mode is "specific"',
        });
      }
      if (
        c.people !== undefined &&
        c.people !== null &&
        (!Array.isArray(c.people) || !c.people.every((p) => nonEmpty(p)))
      ) {
        issues.push({
          path: `${path}.people`,
          message: 'people must be a list of team members',
        });
      }
      if (c.enabled !== undefined && typeof c.enabled !== 'boolean') {
        issues.push({
          path: `${path}.enabled`,
          message: 'enabled must be true or false',
        });
      }
      break;
    case 'update_contact_field':
      if (!nonEmpty(c.field)) {
        issues.push({
          path: `${path}.field`,
          message: 'field name is required',
        });
      }
      if (c.value === undefined || c.value === null || c.value === '') {
        issues.push({
          path: `${path}.value`,
          message: 'field value is required',
        });
      }
      break;
    case 'create_deal':
      if (!nonEmpty(c.pipeline_id)) {
        issues.push({
          path: `${path}.pipeline_id`,
          message: 'pipeline is required',
        });
      }
      if (!nonEmpty(c.stage_id)) {
        issues.push({ path: `${path}.stage_id`, message: 'stage is required' });
      }
      if (!nonEmpty(c.title)) {
        issues.push({ path: `${path}.title`, message: 'title is required' });
      }
      break;
    case 'wait':
      if (
        typeof c.amount !== 'number' ||
        !Number.isFinite(c.amount) ||
        c.amount <= 0
      ) {
        issues.push({
          path: `${path}.amount`,
          message: 'wait amount must be greater than 0',
        });
      }
      if (!['minutes', 'hours', 'days'].includes(String(c.unit))) {
        issues.push({
          path: `${path}.unit`,
          message: 'wait unit must be minutes, hours, or days',
        });
      }
      break;
    case 'condition':
      if (!nonEmpty(c.subject)) {
        issues.push({
          path: `${path}.subject`,
          message: 'condition subject is required',
        });
      } else if (RETIRED_CONDITION_SUBJECTS.has(String(c.subject))) {
        issues.push({
          path: `${path}.subject`,
          message: 'contact tags were retired; check the chat tag instead',
        });
      }
      if (!nonEmpty(c.operand)) {
        issues.push({
          path: `${path}.operand`,
          message: 'condition operand is required',
        });
      } else if (
        c.subject === 'contact_field' &&
        !isConditionContactField(c.operand)
      ) {
        issues.push({
          path: `${path}.operand`,
          message: `unknown contact field: ${String(c.operand)}`,
        });
      }
      break;
    case 'send_webhook':
      if (!nonEmpty(c.url)) {
        issues.push({
          path: `${path}.url`,
          message: 'webhook URL is required',
        });
        break;
      }
      try {
        const u = new URL(String(c.url));
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          issues.push({
            path: `${path}.url`,
            message: 'webhook URL must use http or https',
          });
        }
      } catch {
        issues.push({
          path: `${path}.url`,
          message: 'webhook URL is not a valid URL',
        });
      }
      break;
    case 'close_conversation':
      // No config required.
      break;
    case 'post_team_chat':
      // The channel's account and kind are the engine's to check, on
      // every run; a saved id proves nothing.
      if (!nonEmpty(c.channel_id)) {
        issues.push({
          path: `${path}.channel_id`,
          message: 'team chat channel is required',
        });
      }
      if (!nonEmpty(c.text)) {
        issues.push({
          path: `${path}.text`,
          message: 'message text is required',
        });
      } else if (Array.from(String(c.text)).length > TEAM_CHAT_BODY_MAX) {
        issues.push({
          path: `${path}.text`,
          message: `message text is longer than ${TEAM_CHAT_BODY_MAX} characters`,
        });
      }
      break;
    default:
      issues.push({ path, message: `unknown step type: ${step.step_type}` });
  }
}

export function validateTriggerForActivation(
  triggerType: AutomationTriggerType | string,
  triggerConfig: unknown
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const cfg = (triggerConfig ?? {}) as Record<string, unknown>;

  // A retired trigger (the contact-tag `tag_added`) would never fire.
  if (!KNOWN_TRIGGER_TYPES.has(triggerType)) {
    issues.push({
      path: 'trigger.type',
      message: `unknown trigger type: ${triggerType}`,
    });
    return issues;
  }

  if (!triggerRuns(triggerType)) {
    issues.push({
      path: 'trigger.type',
      message: 'this trigger does not run yet',
    });
    return issues;
  }

  if (triggerType === 'keyword_match') {
    const k = cfg.keywords;
    if (!Array.isArray(k) || k.length === 0) {
      issues.push({
        path: 'trigger.keywords',
        message: 'at least one keyword is required',
      });
    } else if (k.some((v) => typeof v !== 'string' || v.trim() === '')) {
      issues.push({
        path: 'trigger.keywords',
        message: 'keywords cannot be empty strings',
      });
    }
    // A missing match_type defaults to "contains" at runtime (see
    // automations/engine.ts and flows/engine.ts, which both read
    // `match_type ?? "contains"`), so only an explicit, unrecognised
    // value is invalid here. This keeps activation validation in step
    // with the engine and with the builder's "Contains" default — an
    // automation that shows the default in the UI must not be rejected.
    if (
      cfg.match_type != null &&
      cfg.match_type !== 'exact' &&
      cfg.match_type !== 'contains' &&
      cfg.match_type !== 'word'
    ) {
      issues.push({
        path: 'trigger.match_type',
        message: 'match type must be "exact", "contains" or "word"',
      });
    }
  } else if (triggerType === 'intent_match') {
    for (const i of validateIntentTriggerConfig(cfg)) {
      issues.push({ path: `trigger.${i.field}`, message: i.message });
    }
  } else if (triggerType === 'chat_tag_set') {
    if (!nonEmpty(cfg.chat_tag_id)) {
      issues.push({
        path: 'trigger.chat_tag_id',
        message: 'chat tag is required',
      });
      if (nonEmpty(cfg.chat_sub_tag_id)) {
        issues.push({
          path: 'trigger.chat_sub_tag_id',
          message: 'a sub-tag needs its main tag',
        });
      }
    }
  } else if (triggerType === 'time_based') {
    // Read the way the cron reads it (`time-based.ts`): a schedule it
    // cannot read never comes round.
    const schedule = typeof cfg.schedule === 'string' ? cfg.schedule : null;
    if (!parseCron(schedule)) {
      issues.push({
        path: 'trigger.schedule',
        message: 'the schedule is not a valid 5-field cron expression',
      });
    } else if (!firesAtMostOnceADay(schedule)) {
      // The cron skips such a schedule too: its sends have no daily cap
      // and no quiet hours, so hourly would message every customer at
      // the tag every hour.
      issues.push({
        path: 'trigger.schedule',
        message:
          'the schedule can run at most once a day: give the minute and the hour one number each',
        code: 'schedule_more_than_daily',
      });
    }
    // An unreadable zone used to fall back to Dubai without a word.
    const tz = cfg.timezone;
    if (
      tz !== undefined &&
      tz !== null &&
      tz !== '' &&
      (typeof tz !== 'string' || !isValidTimeZone(tz))
    ) {
      issues.push({
        path: 'trigger.timezone',
        message: 'timezone is not a valid IANA time zone, e.g. Asia/Dubai',
      });
    }
    if (!nonEmpty(cfg.chat_tag_id)) {
      issues.push({
        path: 'trigger.chat_tag_id',
        message:
          'chat tag is required: the automation runs for the chats at it',
      });
    }
  } else if (triggerType === 'interactive_reply') {
    const ids = cfg.reply_ids;
    if (!Array.isArray(ids) || ids.length === 0) {
      issues.push({
        path: 'trigger.reply_ids',
        message: 'at least one reply id is required',
      });
    } else if (ids.some((v) => typeof v !== 'string' || v.trim() === '')) {
      issues.push({
        path: 'trigger.reply_ids',
        message: 'reply ids cannot be empty strings',
      });
    }
  }

  return issues;
}

function nonEmpty(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}
