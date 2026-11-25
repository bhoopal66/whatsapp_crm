// ============================================================
// A process-wide bound on concurrent work, shared out between keys
// (workspaces): at most `total` jobs at once and `perKey` of one key;
// the key served longest ago goes next. Within a key a job whose lane
// (an endpoint) is not running goes before one whose lane is, and a
// full lane refuses only its own jobs.
// ============================================================

/** The lane already has `maxWaiting` jobs waiting; this one never ran. */
export class QueueFullError extends Error {}

interface Job {
  lane: string;
  start: () => void;
}

export class FairQueue {
  private readonly waiting = new Map<string, Job[]>(); // next key first
  private readonly running = new Map<string, string[]>(); // key -> lanes
  private active = 0;

  constructor(
    private readonly limits: {
      total: number;
      perKey: number;
      /** Of one lane of a key. */
      maxWaiting: number;
    }
  ) {}

  run<T>(key: string, lane: string, job: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const jobs = this.waiting.get(key) ?? [];
      const ahead = jobs.filter((j) => j.lane === lane).length;
      if (ahead >= this.limits.maxWaiting) {
        reject(new QueueFullError(`${key}/${lane} has ${ahead} jobs waiting`));
        return;
      }
      jobs.push({
        lane,
        start: () => {
          Promise.resolve()
            .then(job)
            .then(resolve, reject)
            .finally(() => this.finished(key, lane));
        },
      });
      this.waiting.set(key, jobs);
      this.next();
    });
  }

  private finished(key: string, lane: string): void {
    const lanes = this.running.get(key) ?? [];
    lanes.splice(lanes.indexOf(lane), 1);
    if (lanes.length === 0) this.running.delete(key);
    this.active -= 1;
    this.next();
  }

  private next(): void {
    while (this.active < this.limits.total) {
      let started = false;
      for (const [key, jobs] of this.waiting) {
        const lanes = this.running.get(key) ?? [];
        if (lanes.length >= this.limits.perKey) continue;
        const free = jobs.findIndex((j) => !lanes.includes(j.lane));
        const [job] = jobs.splice(Math.max(free, 0), 1);
        this.waiting.delete(key);
        if (jobs.length > 0) this.waiting.set(key, jobs); // to the back
        this.running.set(key, [...lanes, job.lane]);
        this.active += 1;
        job.start();
        started = true;
        break;
      }
      if (!started) return;
    }
  }
}
