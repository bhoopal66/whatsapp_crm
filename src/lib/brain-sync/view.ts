/**
 * Display logic for Settings → AI Agents → Brain (ai-brain.tsx). Pure, so
 * the rules the screen shows are unit-tested without a DOM. Message keys
 * returned here are relative to the `AiBrain` catalogue object.
 */
import type {
  BotField,
  BrainApplySummary,
  BrainRunRow,
  BrainStatusResponse,
} from './types';

/** The first `length` characters of a bundle hash or commit, or ''. */
export function shortHash(hash: string | null | undefined, length = 8): string {
  return typeof hash === 'string' ? hash.slice(0, length) : '';
}

const REPO_PART_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * The GitHub page of a commit, or null unless `repo` is a plain
 * `owner/name` and `sha` a hex commit id: both come from the server
 * mirror's state file and end up in an href.
 */
export function commitUrl(
  repo: string | null | undefined,
  sha: string | null | undefined
): string | null {
  if (typeof repo !== 'string' || typeof sha !== 'string') return null;
  if (!COMMIT_SHA_RE.test(sha)) return null;
  const parts = repo.split('/');
  if (parts.length !== 2) return null;
  for (const part of parts) {
    if (!REPO_PART_RE.test(part) || part === '.' || part === '..') {
      return null;
    }
  }
  return `https://github.com/${parts[0]}/${parts[1]}/commit/${sha}`;
}

/** A date for an ISO string, or null when missing or unparseable. */
export function parseTime(iso: string | null | undefined): Date | null {
  if (typeof iso !== 'string' || !iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export type UpdateState = 'up_to_date' | 'update_available' | null;

/**
 * The Applied card's badge: only when something is applied and the
 * fetched bundle is valid, since a missing or broken bundle says
 * nothing about whether the applied version is current.
 */
export function updateState(
  applied: BrainStatusResponse['applied'],
  bundle: BrainStatusResponse['bundle']
): UpdateState {
  if (!applied || !bundle || bundle.state !== 'ok') return null;
  return applied.hash === bundle.hash ? 'up_to_date' : 'update_available';
}

export interface Chip {
  key: string;
  values?: Record<string, number>;
}

/**
 * The history row's summary chips. A section with nothing added, changed
 * or removed gets no chip, so an unchanged run reads as just "no changes".
 */
export function summaryChips(
  summary: BrainApplySummary | null | undefined
): Chip[] {
  if (!summary) return [];
  const chips: Chip[] = [];
  const k = summary.knowledge;
  if (k && k.added + k.changed + k.removed > 0) {
    chips.push({
      key: 'summary.knowledge',
      values: { added: k.added, changed: k.changed, removed: k.removed },
    });
  }
  const a = summary.answers;
  if (a && a.added + a.changed + a.removed > 0) {
    chips.push({
      key: 'summary.answers',
      values: { added: a.added, changed: a.changed, removed: a.removed },
    });
  }
  if (a && a.demoted > 0) {
    chips.push({ key: 'summary.demoted', values: { count: a.demoted } });
  }
  if (summary.banks_changed) chips.push({ key: 'summary.banks' });
  const bot = Array.isArray(summary.bot_changed) ? summary.bot_changed : [];
  if (bot.length > 0) {
    chips.push({ key: 'summary.bot', values: { count: bot.length } });
  }
  return chips;
}

/** Knowledge documents the re-index after a run could not index. */
export function indexFailures(
  summary: BrainApplySummary | null | undefined
): { key: string; error: string }[] {
  const failed = summary?.index?.failed;
  return Array.isArray(failed) ? failed : [];
}

/**
 * Only an earlier, successfully applied version can be rolled back to,
 * and not one whose bundle is the applied one already (an older run of
 * the same bundle, after a repair or a rollback): that does nothing.
 */
export function canRollBackTo(
  run: BrainRunRow,
  appliedHash: string | null
): boolean {
  return (
    run.status === 'applied' && !run.current && run.bundle_hash !== appliedHash
  );
}

export type BotValueView =
  | { kind: 'unset' }
  | { kind: 'bool'; on: boolean }
  | { kind: 'chips'; items: string[] }
  | { kind: 'long'; text: string; chars: number }
  | { kind: 'text'; text: string };

/**
 * How one side (from or to) of a bot-settings change is shown. The
 * preview's values are `unknown` on the wire, so anything of the wrong
 * shape for its field reads as "not set" rather than being guessed at.
 */
export function describeBotValue(
  field: BotField,
  value: unknown
): BotValueView {
  if (value === null || value === undefined) return { kind: 'unset' };
  switch (field) {
    case 'strict_grounding':
      return typeof value === 'boolean'
        ? { kind: 'bool', on: value }
        : { kind: 'unset' };
    case 'escalation_keywords':
      return Array.isArray(value)
        ? {
            kind: 'chips',
            items: value.filter((v): v is string => typeof v === 'string'),
          }
        : { kind: 'unset' };
    case 'system_prompt':
      return typeof value === 'string' && value.trim()
        ? { kind: 'long', text: value, chars: value.length }
        : { kind: 'unset' };
    case 'handoff_message':
    case 'sensitive_data_reply':
    case 'escalation_message':
      return typeof value === 'string' && value.trim()
        ? { kind: 'text', text: value }
        : { kind: 'unset' };
    default: {
      const never: never = field;
      return never;
    }
  }
}

/** Blocking reasons the screen can explain; anything else is shown raw. */
const KNOWN_BLOCKING = ['no_ai_config'] as const;

export function blockingMessage(reason: string): {
  key: string;
  reason?: string;
} {
  return (KNOWN_BLOCKING as readonly string[]).includes(reason)
    ? { key: `blocking.${reason}` }
    : { key: 'blocking.unknown', reason };
}

const ERROR_KEYS: Record<string, string> = {
  stale: 'errors.stale',
  bundle_changed: 'errors.bundleChanged',
  invalid_bundle: 'errors.invalidBundle',
  no_ai_config: 'errors.noAiConfig',
  not_configured: 'errors.notConfigured',
  not_allowed: 'errors.notAllowed',
  no_bundle: 'errors.noBundle',
  run_not_found: 'errors.runNotFound',
};

/**
 * The toast for a refused apply or rollback. A 429 without a known code
 * is the per-person rate limit (its body has no code). `key` is null for
 * any other unknown code: the caller shows its own generic line, never
 * the server's own (English) text. `reload` when the refusal means the
 * screen is out of date: someone else applied (409), the bundle turned
 * out invalid (422), the run is gone (404) or the feature/bundle went
 * away (503).
 */
export function actionError(
  status: number,
  code: unknown
): { key: string | null; reload: boolean } {
  const known = typeof code === 'string' ? (ERROR_KEYS[code] ?? null) : null;
  const key = known ?? (status === 429 ? 'errors.rateLimited' : null);
  const reload =
    status === 409 || status === 422 || status === 404 || status === 503;
  return { key, reload };
}
