import { NextResponse, type NextRequest } from "next/server";
import { errorMessage, logSalesActivity } from "@market-outreach/core";
import { getSalesContext } from "../../../../lib/salesData";

/**
 * Once a day: queue a check of every enabled Instagram account. The checks
 * themselves run in the sales worker, so this route returns in milliseconds.
 * On Mondays it also queues a review of recent conversations that suggests playbook changes for the owner to accept or dismiss.
 *
 * AUTH: CRON_SECRET, as for every cron route.
 */
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured on this deployment." }, { status: 503 });
  const provided = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (provided !== secret) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  if (process.env.DEMO_READ_ONLY === "1" && !(process.env.DATABASE_URL ?? "").trim()) {
    return NextResponse.json({ ok: true, skipped: "read-only demo" });
  }
  try {
    const ctx = await getSalesContext();
    const instagram = await ctx.training.syncAllInstagram();
    if (instagram > 0) {
      await logSalesActivity(ctx.repos.sales.activity, "system", "daily_check", `Daily check queued ${instagram} Instagram account(s).`);
    }
    // Weekly-ish learning pass: suggestions only; nothing in the playbook changes until the owner accepts.
    const day = new Date().toISOString().slice(0, 10);
    const proposals = new Date().getUTCDay() === 1
      ? (await ctx.queue.enqueue("propose_techniques", {}, { dedupeKey: `propose:${day}`, maxAttempts: 2 })).created
      : false;
    return NextResponse.json({ ok: true, instagramSyncsQueued: instagram, proposalsQueued: proposals });
  } catch (error) {
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
}
