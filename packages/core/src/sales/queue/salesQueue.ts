import { randomUUID } from "node:crypto";
import { AiUnavailableError } from "../ai/gateway";
import type { SalesJob, SalesJobKind, SalesJobRepository } from "../types";
import { errorMessage } from "../util";

/**
 * The background queue both agents use.
 *
 * Importing a video, transcribing it, extracting techniques, embedding them,
 * polling a mailbox and drafting a reply all happen here — never inside a
 * page request — so a slow transcription cannot make the dashboard hang and a
 * provider outage cannot lose work.
 *
 * A worker (the cron route, or the "Run now" button) claims due jobs with a
 * lease. If the function dies mid-job, the lease lapses and the job becomes
 * claimable again. Failures retry with exponential backoff; after the last
 * attempt the job is marked dead and shown on the dashboard with its error.
 *
 * Running out of AI budget is not a failure of the job. It is put back with
 * its attempt refunded and tried again in an hour, so a cap reached at 4pm
 * does not leave a pile of permanently failed imports.
 */

export type JobHandler = (job: SalesJob) => Promise<string | void>;
export type JobHandlers = Partial<Record<SalesJobKind, JobHandler>>;

export interface EnqueueOptions {
  dedupeKey?: string | null;
  runAfter?: Date;
  priority?: number;
  maxAttempts?: number;
}

export interface RunSummary {
  claimed: number;
  succeeded: number;
  retried: number;
  dead: number;
  deferred: number;
  details: Array<{ id: string; kind: SalesJobKind; outcome: string }>;
}

/** 1, 2, 4, 8 … minutes, capped at six hours. */
export function backoffMs(attempts: number): number {
  return Math.min(6 * 3600_000, 60_000 * 2 ** Math.max(0, attempts - 1));
}

export class SalesQueue {
  private readonly now: () => Date;

  constructor(
    private readonly repo: SalesJobRepository,
    now?: () => Date
  ) {
    this.now = now ?? (() => new Date());
  }

  async enqueue(kind: SalesJobKind, payload: Record<string, unknown>, options: EnqueueOptions = {}) {
    const timestamp = this.now().toISOString();
    return this.repo.enqueue({
      id: randomUUID(),
      kind,
      payload,
      status: "queued",
      priority: options.priority ?? 0,
      attempts: 0,
      maxAttempts: options.maxAttempts ?? 4,
      runAfter: (options.runAfter ?? this.now()).toISOString(),
      lockedUntil: null,
      lockedBy: null,
      dedupeKey: options.dedupeKey ?? null,
      lastError: null,
      result: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      finishedAt: null,
    });
  }

  /**
   * Runs due jobs until `limit` is reached or `timeBudgetMs` has elapsed.
   *
   * The time budget exists because this runs inside a serverless function
   * with a hard timeout. Stopping early leaves remaining jobs queued for the
   * next tick; being killed mid-job leaves one leased job that recovers when
   * its lease lapses. The first is far tidier.
   */
  async runDue(options: {
    workerId: string;
    handlers: JobHandlers;
    limit?: number;
    timeBudgetMs?: number;
    leaseSeconds?: number;
    kinds?: SalesJobKind[];
  }): Promise<RunSummary> {
    const started = Date.now();
    const summary: RunSummary = { claimed: 0, succeeded: 0, retried: 0, dead: 0, deferred: 0, details: [] };
    const limit = options.limit ?? 10;
    const kinds = options.kinds ?? (Object.keys(options.handlers) as SalesJobKind[]);

    while (summary.claimed < limit && Date.now() - started < (options.timeBudgetMs ?? 50_000)) {
      const [job] = await this.repo.claimDue(
        options.workerId,
        this.now().toISOString(),
        options.leaseSeconds ?? 300,
        1,
        kinds
      );
      if (!job) break;
      summary.claimed += 1;
      const handler = options.handlers[job.kind];
      if (!handler) {
        await this.finish(job, "dead", `No handler is registered for "${job.kind}".`);
        summary.dead += 1;
        summary.details.push({ id: job.id, kind: job.kind, outcome: "dead: no handler" });
        continue;
      }

      try {
        const result = await handler(job);
        await this.repo.update({
          ...job,
          status: "succeeded",
          result: typeof result === "string" ? result.slice(0, 2000) : null,
          lastError: null,
          lockedBy: null,
          lockedUntil: null,
          updatedAt: this.now().toISOString(),
          finishedAt: this.now().toISOString(),
        });
        summary.succeeded += 1;
        summary.details.push({ id: job.id, kind: job.kind, outcome: "succeeded" });
      } catch (error) {
        const message = errorMessage(error).slice(0, 1000);
        // No model connected, over budget, or over the hourly limit: none of
        // these are the job's fault, so it waits (attempt refunded) and resumes
        // by itself once a key is added or the limit resets.
        if (error instanceof AiUnavailableError) {
          await this.repo.update({
            ...job,
            status: "queued",
            attempts: Math.max(0, job.attempts - 1),
            runAfter: new Date(this.now().getTime() + 3600_000).toISOString(),
            lastError: message,
            lockedBy: null,
            lockedUntil: null,
            updatedAt: this.now().toISOString(),
          });
          summary.deferred += 1;
          summary.details.push({ id: job.id, kind: job.kind, outcome: `deferred: ${message}` });
          // Every other AI job would hit the same wall; stop claiming them.
          break;
        }
        if (job.attempts >= job.maxAttempts) {
          await this.finish(job, "dead", message);
          summary.dead += 1;
          summary.details.push({ id: job.id, kind: job.kind, outcome: `dead: ${message}` });
        } else {
          await this.repo.update({
            ...job,
            status: "queued",
            runAfter: new Date(this.now().getTime() + backoffMs(job.attempts)).toISOString(),
            lastError: message,
            lockedBy: null,
            lockedUntil: null,
            updatedAt: this.now().toISOString(),
          });
          summary.retried += 1;
          summary.details.push({ id: job.id, kind: job.kind, outcome: `retry: ${message}` });
        }
      }
    }
    return summary;
  }

  /** Puts a dead or failed job back in the queue with a fresh set of attempts. */
  /**
   * Makes waiting jobs due now. Used by "Process now" after the owner adds a
   * key or raises the budget, so they do not wait out the hour. A job that is
   * still blocked simply defers again without spending anything.
   */
  async releaseWaiting(limit = 200): Promise<number> {
    const nowIso = this.now().toISOString();
    const waiting = (await this.repo.list({ status: "queued", limit })).filter((j) => j.runAfter > nowIso && j.lastError);
    for (const job of waiting) await this.repo.update({ ...job, runAfter: nowIso, updatedAt: nowIso });
    return waiting.length;
  }

  async retry(id: string): Promise<SalesJob | null> {
    const job = await this.repo.get(id);
    if (!job || (job.status !== "dead" && job.status !== "failed" && job.status !== "cancelled")) return job;
    return this.repo.update({
      ...job,
      status: "queued",
      attempts: 0,
      runAfter: this.now().toISOString(),
      lastError: null,
      finishedAt: null,
      updatedAt: this.now().toISOString(),
    });
  }

  private async finish(job: SalesJob, status: "dead" | "failed", error: string): Promise<void> {
    await this.repo.update({
      ...job,
      status,
      lastError: error,
      lockedBy: null,
      lockedUntil: null,
      updatedAt: this.now().toISOString(),
      finishedAt: this.now().toISOString(),
    });
  }
}
