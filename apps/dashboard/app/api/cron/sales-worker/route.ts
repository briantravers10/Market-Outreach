import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { errorMessage, queueMailboxPolls, runSalesWorker } from "@market-outreach/core";
import { getSalesContext } from "../../../../lib/salesData";

/**
 * The Sales AI background worker: processes training imports, embeddings,
 * Instagram syncs, mailbox polls and draft generation from the job queue.
 *
 * Called by Vercel Cron every few minutes (apps/dashboard/vercel.json). Each
 * run claims jobs with a lease, so two overlapping runs never process the same
 * job; work left when the time budget runs out waits for the next tick.
 *
 * AUTH: requires CRON_SECRET, like every other cron route. Without it the route
 * refuses rather than running open — it spends AI budget.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured on this deployment." }, { status: 503 });
  }
  const provided = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (provided !== secret) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  if (process.env.DEMO_READ_ONLY === "1" && !(process.env.DATABASE_URL ?? "").trim()) {
    return NextResponse.json({ ok: true, skipped: "read-only demo" });
  }

  try {
    const ctx = await getSalesContext();
    // Every tick checks connected mailboxes; one live poll per mailbox at a time.
    await queueMailboxPolls(ctx.repos, ctx.queue);
    // Campaign email: one send check per tick (the service spaces sends out),
    // follow-ups and CRM updates once an hour.
    const at = new Date();
    const slot = at.toISOString().slice(0, 16);
    const hour = at.toISOString().slice(0, 13);
    await ctx.queue.enqueue("send_campaign_emails", {}, { dedupeKey: `campaign-send:${slot}`, maxAttempts: 1, priority: 1 });
    await ctx.queue.enqueue("campaign_follow_ups", {}, { dedupeKey: `campaign-follow-ups:${hour}`, maxAttempts: 2 });
    await ctx.queue.enqueue("campaign_crm_sync", {}, { dedupeKey: `campaign-crm:${hour}`, maxAttempts: 2 });
    const summary = await runSalesWorker(ctx, { workerId: `cron-${randomUUID().slice(0, 8)}`, timeBudgetMs: 50_000 });
    return NextResponse.json({ ok: true, ...summary, details: summary.details.slice(0, 50) });
  } catch (error) {
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}
