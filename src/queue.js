import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const attempts = 4;
export const leaseMs = 180_000;

export class Queue {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS jobs (
        key TEXT PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0, available INTEGER NOT NULL DEFAULT 0,
        lease TEXT, error TEXT
      );
    `);
  }
  enqueue(job) {
    return Boolean(
      this.db
        .prepare("INSERT OR IGNORE INTO jobs(key,payload) VALUES (?,?)")
        .run(job.key, JSON.stringify(job)).changes,
    );
  }
  claim(now = Date.now()) {
    // The update atomically assigns a lease, including jobs left by a crashed worker.
    this.db
      .prepare(
        "UPDATE jobs SET state='failed',error='Retry budget exhausted' WHERE state='running' AND available<=? AND attempts>=?",
      )
      .run(now, attempts);
    const lease = randomUUID();
    const row = this.db
      .prepare(
        `
      UPDATE jobs SET state='running', attempts=attempts+1, lease=?, available=?
      WHERE key=(SELECT key FROM jobs WHERE state IN ('queued','running')
        AND available<=? AND attempts<? ORDER BY available,rowid LIMIT 1)
      RETURNING payload, attempts
    `,
      )
      .get(lease, now + leaseMs, now, attempts);
    return row && { job: JSON.parse(row.payload), count: row.attempts, lease };
  }
  finish(task) {
    this.db
      .prepare(
        "UPDATE jobs SET state='done',lease=NULL,error=NULL WHERE key=? AND lease=? AND state='running'",
      )
      .run(task.job.key, task.lease);
  }
  fail(task, message, retry, now = Date.now()) {
    const again = retry && task.count < attempts;
    this.db
      .prepare(
        "UPDATE jobs SET state=?,available=?,lease=NULL,error=? WHERE key=? AND lease=? AND state='running'",
      )
      .run(
        again ? "queued" : "failed",
        now + 10_000 * 2 ** (task.count - 1),
        message,
        task.job.key,
        task.lease,
      );
  }
  close() {
    this.db.close();
  }
}

export async function worker(queue, review, signal) {
  while (!signal.aborted) {
    const task = queue.claim();
    if (!task) {
      await sleep(500, undefined, { signal }).catch((error) => {
        if (!signal.aborted) throw error;
      });
      continue;
    }
    try {
      // Deadline is shorter than the lease, so an active job cannot overlap its retry.
      await review(task.job, AbortSignal.timeout(120_000));
      queue.finish(task);
    } catch (error) {
      const message =
        error instanceof ReviewError
          ? error.message
          : "Unexpected review failure";
      queue.fail(task, message, error.retry !== false);
      console.error("Review job", task.job.key, message);
    }
  }
}

export class ReviewError extends Error {
  constructor(message, retry = false) {
    super(message);
    this.retry = retry;
  }
}
