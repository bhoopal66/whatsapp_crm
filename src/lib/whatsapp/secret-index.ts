/**
 * Which stored row a webhook secret belongs to, without reading and
 * decrypting every row on every request.
 *
 * The Whapi webhook (and Meta's handshake) authenticate by a per-number
 * secret kept encrypted in `whatsapp_config`. Finding the row meant
 * loading every row of the provider and decrypting each one, for any
 * request from anyone: a loop of `?secret=x` was a cheap way to load the
 * database and the CPU. This index keeps sha256(secret) → row id in
 * memory:
 *
 *   - a hit is answered from memory (the caller then reads that one row
 *     by id and checks the secret again, so a rotated or removed secret
 *     never matches on a stale entry);
 *   - a miss reloads the rows at most once per `minReloadMs` (a new
 *     number's first webhook waits a few seconds at worst, and a flood of
 *     wrong secrets costs one reload per window, not one per request);
 *   - the whole index is refreshed after `ttlMs`, in the background: a
 *     known secret never waits for a read;
 *   - a read that makes no progress for `readTimeoutMs` has failed (and is
 *     aborted), and nobody waits longer than that for one: one silent
 *     connection, or one workspace's pile of rows, cannot hold up every
 *     webhook. What a read got through before it failed is kept, beside
 *     everything already known: nothing is ever wiped by a failure;
 *   - `put()` after a save: that row's new secret counts at once and the
 *     other rows' entries stay. `invalidate()` when the row is not known:
 *     the next miss reads afresh, and hits are still answered;
 *   - a secret that is not found while the last read failed is `failed`
 *     (the route answers 503), not unknown: the sender has to come back.
 *
 * Only hashes of secrets are kept, never the secrets. Never throws.
 */
import { createHash } from 'node:crypto';

export interface SecretIndexDeps<Row> {
  /**
   * Every candidate row; null when the read failed. A paged read hands
   * each page to `onPage` as it arrives (it counts at once, and the time
   * limit starts over) and stops on `signal`.
   */
  loadAll: (
    onPage: (rows: Row[]) => void,
    signal: AbortSignal
  ) => Promise<Row[] | null>;
  /** The row's id and its plain secret (null: unusable, skipped). */
  idOf: (row: Row) => string;
  secretOf: (row: Row) => string | null;
  ttlMs?: number;
  minReloadMs?: number;
  readTimeoutMs?: number;
  now?: () => number;
}

export type SecretLookup =
  { failed: false; id: string | null } | { failed: true; id: null };

const hash = (s: string) =>
  createHash('sha256').update(s, 'utf8').digest('hex');

/** One secret per row: the row's earlier entry goes. */
function replace(map: Map<string, string>, id: string, h: string): void {
  for (const [key, value] of map) if (value === id) map.delete(key);
  map.set(h, id);
}

export class SecretIndex<Row> {
  private byHash = new Map<string, string>();
  private loadedAt = -Infinity;
  private loaded = false;
  private lastReadFailed = false;
  /** Bumped by invalidate(): a read started before it is not kept. */
  private generation = 0;
  private inflight: Promise<boolean> | null = null;
  /** Row id → hash of the saves since the running read began. */
  private savedDuringRead = new Map<string, string>();

  constructor(private readonly deps: SecretIndexDeps<Row>) {}

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  private get readTimeoutMs() {
    return this.deps.readTimeoutMs ?? 4_000;
  }

  private async readInTime(
    onPage: (rows: Row[]) => void
  ): Promise<Row[] | null> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let giveUp: () => void = () => {};
    const late = new Promise<null>((resolve) => {
      giveUp = () => {
        abort.abort();
        resolve(null);
      };
      timer = setTimeout(giveUp, this.readTimeoutMs);
    });
    const page = (rows: Row[]) => {
      if (abort.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(giveUp, this.readTimeoutMs);
      onPage(rows);
    };
    try {
      return await Promise.race([this.deps.loadAll(page, abort.signal), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private addTo(map: Map<string, string>, rows: Row[]): void {
    for (const row of rows) {
      let secret: string | null = null;
      try {
        secret = this.deps.secretOf(row);
      } catch {
        secret = null;
      }
      if (secret) map.set(hash(secret), this.deps.idOf(row));
    }
  }

  /** Reloads once even when many requests ask at the same moment. */
  private reload(): Promise<boolean> {
    if (this.inflight) return this.inflight;
    const generation = this.generation;
    const current = () => generation === this.generation;
    this.savedDuringRead = new Map();
    const read = (async () => {
      let ok = false;
      try {
        const next = new Map<string, string>();
        const rows = await this.readInTime((page) => {
          const seen = new Map<string, string>();
          this.addTo(seen, page);
          for (const [h, id] of seen) {
            next.set(h, id);
            // A row saved meanwhile: its old secret stays gone.
            if (current() && !this.savedDuringRead.has(id)) {
              this.byHash.set(h, id);
            }
          }
        });
        if (!rows) return false;
        this.addTo(next, rows);
        ok = true;
        if (current()) {
          // What the read may have missed or read too early.
          for (const [id, h] of this.savedDuringRead) replace(next, id, h);
          this.byHash = next;
          this.loaded = true;
        }
        return true;
      } catch {
        return false;
      } finally {
        if (current()) {
          // A failed read also counts: it is not retried on every request.
          this.loadedAt = this.now();
          this.lastReadFailed = !ok;
          this.inflight = null;
        }
      }
    })();
    this.inflight = read;
    return read;
  }

  /** This row now has this secret (its save is committed). */
  put(id: string, secret: string): void {
    const h = hash(secret);
    replace(this.byHash, id, h);
    this.savedDuringRead.set(id, h);
  }

  /**
   * Some row's secret was just changed: the next miss reads afresh. What
   * is known stays: the caller reads the row and compares again, so a
   * changed or removed secret never matches on it.
   */
  invalidate(): void {
    this.generation += 1;
    this.inflight = null;
    this.lastReadFailed = false;
    this.loadedAt = -Infinity;
  }

  /** The read's answer, or false to a caller that waited long enough. */
  private async waited(read: Promise<boolean>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.readTimeoutMs);
    });
    try {
      return await Promise.race([read, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async find(secret: string): Promise<SecretLookup> {
    if (!secret) return { failed: false, id: null };
    const h = hash(secret);
    const age = this.now() - this.loadedAt;
    const ttl = this.deps.ttlMs ?? 60_000;
    const minReload = this.deps.minReloadMs ?? 5_000;
    const known = this.byHash.get(h);
    if (known !== undefined) {
      // The caller reads that row and compares again: an old answer is safe.
      if (age >= ttl) void this.reload();
      return { failed: false, id: known };
    }
    if (!this.loaded || age >= ttl || age >= minReload) {
      let generation = this.generation;
      let ok = await this.waited(this.reload());
      // Saved while that read was running: its answer is not current. A
      // newer read may already be in.
      if (generation !== this.generation) {
        generation = this.generation;
        ok =
          this.loadedAt !== -Infinity
            ? !this.lastReadFailed
            : await this.waited(this.reload());
      }
      const found = this.byHash.get(h);
      // Failed, or still running: unknown only to a read that finished.
      if (found === undefined && (generation !== this.generation || !ok))
        return { failed: true, id: null };
    }
    const id = this.byHash.get(h) ?? null;
    if (id === null && this.lastReadFailed) return { failed: true, id: null };
    return { failed: false, id };
  }
}
