import { randomUUID } from "node:crypto";
import type { IntegrationAccount, SalesRepositories } from "../types";
import type { TrainingService } from "../training/trainingService";
import { parseInstagramInput } from "../training/instagramUrls";
import { logSalesActivity } from "../util";
import { MetaGraphClient, MetaGraphError, explainMetaError } from "./metaGraph";
import type { SecretBox } from "./secretBox";

/**
 * Connecting the owner's Instagram professional account, and syncing the
 * accounts they want to learn from through Business Discovery.
 */

export async function getInstagramAccount(repos: SalesRepositories): Promise<IntegrationAccount | null> {
  const accounts = await repos.integrations.list("instagram");
  return accounts.find((a) => a.status === "connected") ?? accounts[0] ?? null;
}

export async function connectInstagram(deps: {
  repos: SalesRepositories;
  client: MetaGraphClient;
  box: SecretBox;
  training: TrainingService;
  code: string;
  redirectUri: string;
  now?: () => Date;
}): Promise<{ account: IntegrationAccount; syncsQueued: number }> {
  const now = deps.now ?? (() => new Date());
  const token = await deps.client.exchangeCode(deps.code, deps.redirectUri);
  const [me, linked] = await Promise.all([deps.client.me(token.accessToken), deps.client.linkedInstagramAccounts(token.accessToken)]);
  if (linked.length === 0) {
    throw new Error(
      "Signed in, but none of your Facebook Pages has an Instagram professional account linked (or the Page permission was not granted). " +
        "In Instagram, switch to a Business or Creator account and link it to a Facebook Page, then connect again and allow every permission."
    );
  }
  const primary = linked[0];
  const timestamp = now().toISOString();
  const existing = (await deps.repos.integrations.list("instagram")).find((a) => a.externalUserId === primary.igUserId);
  const account = await deps.repos.integrations.upsert({
    id: existing?.id ?? randomUUID(),
    provider: "instagram",
    accountEmail: null,
    displayName: primary.username ? `@${primary.username}` : primary.pageName,
    externalUserId: primary.igUserId,
    encryptedRefreshToken: null,
    encryptedAccessToken: deps.box.encrypt(token.accessToken),
    accessExpiresAt: token.expiresAt,
    scopes: null,
    status: "connected",
    lastSyncAt: existing?.lastSyncAt ?? null,
    syncCursor: null,
    lastError: null,
    metadata: {
      facebookUserId: me.id,
      facebookName: me.name,
      pageId: primary.pageId,
      pageName: primary.pageName,
      otherLinkedAccounts: linked.slice(1).map((l) => l.username ?? l.igUserId),
    },
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  });
  await logSalesActivity(deps.repos.activity, "owner", "instagram_connected", `Connected Instagram account ${account.displayName ?? primary.igUserId}.`, { now });
  const syncsQueued = await deps.training.onInstagramConnected();
  return { account, syncsQueued };
}

export async function disconnectInstagram(repos: SalesRepositories, now: () => Date = () => new Date()): Promise<void> {
  for (const account of await repos.integrations.list("instagram")) {
    await repos.integrations.upsert({
      ...account,
      encryptedAccessToken: null,
      encryptedRefreshToken: null,
      status: "disconnected",
      updatedAt: now().toISOString(),
    });
  }
  await logSalesActivity(repos.activity, "owner", "instagram_disconnected", "Disconnected Instagram. Stored tokens were deleted.", { now });
}

export interface InstagramSyncDeps {
  repos: SalesRepositories;
  client: MetaGraphClient | null;
  box: SecretBox | null;
  training: TrainingService;
  now?: () => Date;
  /** Pages of 25 on a source's first sync; later syncs stop at the first known post. */
  firstSyncPages?: number;
}

/**
 * Checks one Instagram account for new posts. Every outcome — including
 * "personal account, cannot be read" — is recorded on the source so the
 * dashboard shows it; only transient failures (rate limits, network) throw,
 * so the queue retries those.
 */
export async function syncInstagramSource(deps: InstagramSyncDeps, sourceId: string): Promise<string> {
  const now = deps.now ?? (() => new Date());
  const { repos } = deps;
  const source = await repos.training.getSource(sourceId);
  if (!source || source.kind !== "instagram_account" || !source.instagramUsername) return "Not an Instagram account source.";
  if (!source.enabled) return "Source disabled; not checked.";

  const record = async (changes: Partial<typeof source>) => {
    const fresh = (await repos.training.getSource(sourceId)) ?? source;
    await repos.training.updateSource({ ...fresh, lastCheckedAt: now().toISOString(), updatedAt: now().toISOString(), ...changes });
  };

  const account = await getInstagramAccount(repos);
  if (!deps.client || !deps.box || !account || account.status !== "connected" || !account.encryptedAccessToken || !account.externalUserId) {
    const reason = !deps.client
      ? "META_APP_ID and META_APP_SECRET are not set."
      : !deps.box
        ? "SALES_TOKEN_ENCRYPTION_KEY is not set, so the stored token cannot be read."
        : "No Instagram professional account is connected.";
    await record({ status: "needs_connection", lastError: reason });
    return reason;
  }

  let token: string;
  try {
    token = deps.box.decrypt(account.encryptedAccessToken);
  } catch {
    const reason = "The stored Instagram token could not be decrypted (was SALES_TOKEN_ENCRYPTION_KEY changed?). Reconnect Instagram.";
    await repos.integrations.upsert({ ...account, status: "error", lastError: reason, updatedAt: now().toISOString() });
    await record({ status: "error", lastError: reason });
    return reason;
  }

  const firstSync = !source.lastSuccessAt;
  const maxPages = firstSync ? (deps.firstSyncPages ?? 2) : 4;
  let cursor: string | null = null;
  let created = 0;
  let seen = 0;
  try {
    for (let page = 0; page < maxPages; page += 1) {
      const result = await deps.client.discover(token, account.externalUserId, source.instagramUsername, cursor);
      let reachedKnown = false;
      for (const media of result.media) {
        seen += 1;
        const parsed = media.permalink ? parseInstagramInput(media.permalink) : null;
        const shortcode = parsed && parsed.kind === "post" ? parsed.shortcode : null;
        const outcome = await deps.training.ingestDiscoveredMedia(source, { ...media, shortcode });
        if (outcome.created) created += 1;
        else reachedKnown = true;
      }
      cursor = result.nextCursor;
      // Newest first: once a page contains a post we already have, everything
      // older is known too (on later syncs).
      if (!cursor || (!firstSync && reachedKnown)) break;
    }
  } catch (error) {
    const message = explainMetaError(error, source.instagramUsername);
    if (error instanceof MetaGraphError && error.tokenInvalid) {
      await repos.integrations.upsert({ ...account, status: "error", lastError: message, updatedAt: now().toISOString() });
    }
    await record({ status: "error", lastError: message });
    await logSalesActivity(repos.activity, "training_agent", "instagram_sync_failed", `@${source.instagramUsername}: ${message}`, {
      level: "warn",
      subjectType: "source",
      subjectId: source.id,
      now,
    });
    // Transient problems are retried by the queue; permanent ones are recorded and stop here.
    if (error instanceof MetaGraphError && error.rateLimited) throw new Error(message);
    if (!(error instanceof MetaGraphError)) throw error;
    return message;
  }

  await repos.training.refreshSourceCounters(source.id);
  await record({ status: "active", lastSuccessAt: now().toISOString(), lastError: null });
  await repos.integrations.upsert({ ...account, lastSyncAt: now().toISOString(), lastError: null, updatedAt: now().toISOString() });
  const summary = `@${source.instagramUsername}: ${created} new post(s) of ${seen} checked.`;
  if (created > 0 || firstSync) {
    await logSalesActivity(repos.activity, "training_agent", "instagram_synced", summary, { subjectType: "source", subjectId: source.id, now });
  }
  return summary;
}
