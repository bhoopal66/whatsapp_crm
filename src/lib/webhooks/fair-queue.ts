// ============================================================
// A process-wide bound on concurrent work, shared out between keys
// (workspaces): at most `total` jobs at once and `perKey` of one key;
// the key served longest ago goes next. Within a key the oldest job
// whose lane (an endpoint) is not running goes first, else the oldest
// job. A full lane refuses only its own jobs; a key with
// `maxWaitingPerKey` jobs waiting refuses all of them, so one key's
// many lanes cannot hold the process's memory.
//
// Every step is O(lanes of a key): each lane is a FIFO of its own, and
// its length and the key's total are counted, never scanned. A key
// once had to be scanned at each enqueue, quadratic in a burst on the
// one Node thread every workspace shares.
// ============================================================

/** The lane or its key already has as many jobs waiting as it may. */
export class QueueFullError extends Error {}

interface Job {
  /** Order of arrival, process-wide: the oldest head goes first. */
  seq: number;
  start: () => void;
}

/** A FIFO whose shift is O(1): the head moves, the array is compacted
 *  when the dead prefix is most of it. */
class Fifo {
  private items: (Job | undefined)[] = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }

  peek(): Job | undefined {
    return this.items[this.head];
  }

  push(job: Job): void {
    this.items.push(job);
  }

  shift(): Job | undefined {
    const job = this.items[this.head];
    this.items[this.head] = undefined;
    this.head += 1;
    if (this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return job;
  }
}

interface KeyQueue {
  lanes: Map<string, Fifo>;
  size: number;
}

export class FairQueue {
  private readonly waiting = new Map<string, KeyQueue>(); // next key first
  private readonly running = new Map<string, string[]>(); // key -> lanes
  private active = 0;
  private seq = 0;

  constructor(
    private readonly limits: {
      total: number;
      perKey: number;
      /** Of one lane of a key. */
      maxWaiting: number;
      /** Of all lanes of one key together. */
      maxWaitingPerKey: number;
    }
  ) {}

  run<T>(key: string, lane: string, job: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const queue = this.waiting.get(key) ?? { lanes: new Map(), size: 0 };
      const fifo = queue.lanes.get(lane) ?? new Fifo();
      if (fifo.length >= this.limits.maxWaiting) {
        reject(
          new QueueFullError(`${key}/${lane} has ${fifo.length} jobs waiting`)
        );
        return;
      }
      if (queue.size >= this.limits.maxWaitingPerKey) {
        reject(new QueueFullError(`${key} has ${queue.size} jobs waiting`));
        return;
      }
      fifo.push({
        seq: this.seq++,
        start: () => {
          Promise.resolve()
            .then(job)
            .then(resolve, reject)
            .finally(() => this.finished(key, lane));
        },
      });
      queue.lanes.set(lane, fifo);
      queue.size += 1;
      this.waiting.set(key, queue);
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

  /** The lane of `queue` to serve next: the oldest head among lanes not
   *  running, else the oldest head. */
  private pick(queue: KeyQueue, running: string[]): string {
    let idle: [string, number] | undefined;
    let any: [string, number] | undefined;
    for (const [lane, fifo] of queue.lanes) {
      const seq = fifo.peek()!.seq;
      if (!any || seq < any[1]) any = [lane, seq];
      if (!running.includes(lane) && (!idle || seq < idle[1]))
        idle = [lane, seq];
    }
    return (idle ?? any)![0];
  }

  private next(): void {
    while (this.active < this.limits.total) {
      let started = false;
      for (const [key, queue] of this.waiting) {
        const lanes = this.running.get(key) ?? [];
        if (lanes.length >= this.limits.perKey) continue;
        const lane = this.pick(queue, lanes);
        const fifo = queue.lanes.get(lane)!;
        const job = fifo.shift()!;
        if (fifo.length === 0) queue.lanes.delete(lane);
        queue.size -= 1;
        this.waiting.delete(key);
        if (queue.size > 0) this.waiting.set(key, queue); // to the back
        this.running.set(key, [...lanes, lane]);
        this.active += 1;
        job.start();
        started = true;
        break;
      }
      if (!started) return;
    }
  }
}
