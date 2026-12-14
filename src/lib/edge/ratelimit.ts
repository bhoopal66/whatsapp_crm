/**
 * Sliding-window rate limiter (sliding log) with per-scope limits and a
 * per-scope failure policy: webhook scopes fail open, admin scopes fail
 * closed.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { consoleLogger, type EdgeLogger } from './logger';
import { callEdgeRpc, callerNow, firstRow, type RpcClockOptions } from './rpc';

export type ScopeConfig = {
  limit: number;
  windowMs: number;
  failOpen: boolean;
};

export const DEFAULT_SCOPES = {
  'webhook.number': { limit: 4, windowMs: 1000, failOpen: true },
  'webhook.ip': { limit: 600, windowMs: 1000, failOpen: true },
  'admin.ip': { limit: 10, windowMs: 1000, failOpen: false },
  'admin.user': { limit: 30, windowMs: 1000, failOpen: false },
  // Password attempts on one person, from every address together (and, for
  // a device that has signed in as them before, on that device alone). The
  // lockout counts per address, so a rented pool of addresses was not
  // stopped by it. Fail closed, as the lockout does.
  'signin.person': { limit: 60, windowMs: 3_600_000, failOpen: false },
  'brain.search': { limit: 60, windowMs: 60_000, failOpen: true },
  // The public web form (migration 249): 10 a minute per client IP
  // (submissions and preflights), 5 an hour per client IP on one form,
  // and 200 an hour per form. The per-(IP, form) bucket sits well below
  // the per-form cap so a few addresses cannot spend a form's hour for
  // everyone (at 10 a minute, 20 IPs could). Fail closed: the form
  // writes contacts and tasks for anyone on the internet, and when the
  // rate store is down the database the submission needs is too.
  'webform.ip': { limit: 10, windowMs: 60_000, failOpen: false },
  'webform.ip_token': { limit: 5, windowMs: 3_600_000, failOpen: false },
  'webform.token': { limit: 200, windowMs: 3_600_000, failOpen: false },
  // The public API (/api/v1), per key: RATE_LIMITS.publicApi, shared by
  // every instance (an in-process count let each Vercel instance or
  // replica grant its own 120). Fail open: Compass, the MCP server and
  // every integration live on this API; requireApiKey falls back to the
  // in-process count while the store is down.
  'api.key': { limit: 120, windowMs: 60_000, failOpen: true },
} as const satisfies Record<string, ScopeConfig>;

export type RateDecision = {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  degraded?: true;
};
export type StoreResult = {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
};

export interface RateStore {
  /** Prune the window, count, and record the hit only if allowed — atomically per (scope, key). */
  hit(
    scope: string,
    key: string,
    limit: number,
    windowMs: number,
    now: number | undefined
  ): Promise<StoreResult>;
}

export class RateLimiter {
  constructor(
    private readonly store: RateStore,
    private readonly scopes: Record<string, ScopeConfig> = DEFAULT_SCOPES,
    private readonly log: EdgeLogger = consoleLogger
  ) {}

  /** `now` (epoch ms) is optional: the RPC store uses the database clock when it is omitted. */
  async check(scope: string, key: string, now?: number): Promise<RateDecision> {
    const cfg = this.scopes[scope];
    if (!cfg) throw new Error(`rate limit scope not configured: ${scope}`);
    try {
      return await this.store.hit(scope, key, cfg.limit, cfg.windowMs, now);
    } catch (err) {
      this.log.warn(
        `rate-limit store failed; failing ${cfg.failOpen ? 'open' : 'closed'}`,
        { scope, key, err: String(err) }
      );
      return cfg.failOpen
        ? { allowed: true, remaining: 0, retryAfterMs: 0, degraded: true }
        : {
            allowed: false,
            remaining: 0,
            retryAfterMs: cfg.windowMs,
            degraded: true,
          };
    }
  }
}

export class MemoryRateStore implements RateStore {
  private readonly logs = new Map<string, number[]>();

  async hit(
    scope: string,
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now()
  ): Promise<StoreResult> {
    const id = `${scope}\u0000${key}`;
    const log = this.logs.get(id) ?? [];
    while (log.length > 0 && log[0] <= now - windowMs) log.shift();
    if (log.length >= limit) {
      this.logs.set(id, log);
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: log[0] + windowMs - now,
      };
    }
    log.push(now);
    this.logs.set(id, log);
    return { allowed: true, remaining: limit - log.length, retryAfterMs: 0 };
  }

  /** Entries currently held for (scope, key) — exposed for tests. */
  size(scope: string, key: string): number {
    return this.logs.get(`${scope}\u0000${key}`)?.length ?? 0;
  }
}

/**
 * One `edge_rate_check` call per hit, so every app instance shares the
 * same window. The database clock is used unless built with
 * `useCallerClock` (tests replaying fixed times).
 */
export class RpcRateStore implements RateStore {
  constructor(
    private readonly client: SupabaseClient,
    private readonly opts: RpcClockOptions = {}
  ) {}

  async hit(
    scope: string,
    key: string,
    limit: number,
    windowMs: number,
    now?: number
  ): Promise<StoreResult> {
    const data = await callEdgeRpc(this.client, 'edge_rate_check', {
      p_scope: scope,
      p_key: key,
      p_limit: limit,
      p_window_ms: windowMs,
      ...callerNow(this.opts.useCallerClock, now),
    });
    const row = firstRow('edge_rate_check', data);
    const { allowed, remaining, retry_after_ms } = row;
    if (
      typeof allowed !== 'boolean' ||
      typeof remaining !== 'number' ||
      typeof retry_after_ms !== 'number'
    ) {
      throw new Error('edge_rate_check returned a malformed row');
    }
    return { allowed, remaining, retryAfterMs: retry_after_ms };
  }
}
