import "server-only";
import path from "node:path";
import { createSalesContext, PipedriveCrmAdapter, PipedriveReader, type CampaignCrm, type SalesContext } from "@market-outreach/core";
import { defaultDbPath } from "@market-outreach/db";
import { getRepos } from "./data";

/**
 * Server-only wiring for the Sales AI pages.
 *
 * Built per request: it reads the environment and the integration table each
 * time, so a key added or an account connected shows up on the next page load
 * without a redeploy, and the page can never show a stale connection state.
 */
/**
 * Campaigns update Pipedrive through the same adapter as the rest of the app,
 * so its practice/live switch (PIPEDRIVE_LIVE_SYNC) applies here too.
 */
function campaignCrm(): CampaignCrm {
  const repos = getRepos();
  const adapter = new PipedriveCrmAdapter(repos.crm);
  const reader = new PipedriveReader();
  return {
    pushLead: (lead) => adapter.pushLead(lead),
    logCall: (leadId, detail) => adapter.logCall(leadId, detail),
    getRecords: (leadId) => adapter.getRecords(leadId),
    dealStatus: async (dealId) => (reader.configured && Number.isFinite(Number(dealId)) ? reader.getDealStatus(Number(dealId)) : null),
  };
}

export async function getSalesContext(): Promise<SalesContext> {
  return createSalesContext({
    repos: getRepos(),
    campaignCrm: campaignCrm(),
    // Next to the SQLite file in development (data/uploads, gitignored).
    // Ignored on Vercel, where only Supabase Storage is used.
    localUploadRoot: path.join(path.dirname(defaultDbPath()), "uploads"),
  });
}

/** Formats integer micro-dollars as dollars and cents. */
export function formatMicros(micros: number): string {
  const dollars = micros / 1_000_000;
  if (dollars > 0 && dollars < 0.01) return "< $0.01";
  return `$${dollars.toFixed(2)}`;
}

export function relativeTime(iso: string | null): string {
  if (!iso) return "never";
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff)) return iso;
  const minutes = Math.round(diff / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return iso.slice(0, 10);
}
