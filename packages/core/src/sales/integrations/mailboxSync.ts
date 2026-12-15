import { randomUUID } from "node:crypto";
import type { CommsService } from "../../comms/commsService";
import type { Repositories } from "../../types";
import type { SalesQueue } from "../queue/salesQueue";
import type { IntegrationAccount } from "../types";
import { errorMessage, logSalesActivity, normalizeEmail } from "../util";
import type { SalesHttpTransport } from "./http";
import {
  GmailClient,
  MailboxAuthError,
  MailboxOAuth,
  OutlookClient,
  mailboxConfigFromEnv,
  type MailboxClient,
  type MailboxProvider,
  type MailMessage,
} from "./mailbox";
import type { SecretBox } from "./secretBox";

/**
 * Connecting Gmail / Outlook mailboxes, reading replies from them, and giving
 * the send path a client for the right mailbox.
 *
 * Only sales conversations are imported: a message is read in only when its
 * sender is a lead, someone we have already exchanged messages with, or it is
 * in a thread we are part of. Everything else in the inbox is left alone and
 * never stored.
 */

type Env = Record<string, string | undefined>;

export interface MailboxDeps {
  repos: Repositories;
  box: SecretBox | null;
  env: Env;
  http?: SalesHttpTransport;
  now?: () => Date;
}

/** First poll after connecting looks back this far, so replies that arrived just before are not missed. */
const FIRST_LOOKBACK_MS = 3 * 24 * 3600_000;
const AUTOMATED_SENDER = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|notifications?)@/i;

export function mailboxThreadKey(provider: string, accountId: string, threadId: string | null, fallbackAddress: string): string {
  return threadId ? `${provider}:${accountId}:${threadId}` : `addr:${normalizeEmail(fallbackAddress)}`;
}

export function oauthFor(provider: MailboxProvider, deps: Pick<MailboxDeps, "env" | "http" | "now">): MailboxOAuth | null {
  const { config } = mailboxConfigFromEnv(provider, deps.env);
  return config ? new MailboxOAuth(provider, config, deps.http, deps.now) : null;
}

function clientFor(provider: MailboxProvider, accessToken: string, http?: SalesHttpTransport): MailboxClient {
  return provider === "gmail" ? new GmailClient(accessToken, http) : new OutlookClient(accessToken, http);
}

export async function listMailboxes(repos: Repositories): Promise<IntegrationAccount[]> {
  const [gmail, outlook] = await Promise.all([repos.sales.integrations.list("gmail"), repos.sales.integrations.list("outlook")]);
  return [...gmail, ...outlook];
}

export async function connectMailbox(
  deps: MailboxDeps & { queue: SalesQueue },
  provider: MailboxProvider,
  code: string,
  redirectUri: string
): Promise<IntegrationAccount> {
  const now = deps.now ?? (() => new Date());
  const oauth = oauthFor(provider, deps);
  if (!oauth) throw new Error(`${provider === "gmail" ? "GOOGLE" : "MICROSOFT"}_CLIENT_ID and _CLIENT_SECRET are not set.`);
  if (!deps.box) throw new Error("SALES_TOKEN_ENCRYPTION_KEY is not set, so the mailbox token cannot be stored safely.");
  const tokens = await oauth.exchangeCode(code, redirectUri);
  const profile = await clientFor(provider, tokens.accessToken, deps.http).profileEmail();
  if (!profile.email) throw new Error("Signed in, but the mailbox address could not be read.");

  const timestamp = now().toISOString();
  const existing = (await deps.repos.sales.integrations.list(provider)).find((a) => a.accountEmail === profile.email);
  if (!tokens.refreshToken && !existing?.encryptedRefreshToken) {
    throw new Error("The provider did not grant offline access, so the mailbox could only be read for an hour. Connect again and allow every permission.");
  }
  const account = await deps.repos.sales.integrations.upsert({
    id: existing?.id ?? randomUUID(),
    provider,
    accountEmail: profile.email,
    displayName: profile.name,
    externalUserId: profile.email,
    encryptedRefreshToken: tokens.refreshToken ? deps.box.encrypt(tokens.refreshToken) : existing!.encryptedRefreshToken,
    encryptedAccessToken: deps.box.encrypt(tokens.accessToken),
    accessExpiresAt: tokens.expiresAt,
    scopes: tokens.scope,
    status: "connected",
    lastSyncAt: existing?.lastSyncAt ?? null,
    syncCursor: existing?.syncCursor ?? new Date(now().getTime() - FIRST_LOOKBACK_MS).toISOString(),
    lastError: null,
    metadata: { ...(existing?.metadata ?? {}), connectedAt: timestamp },
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  });
  await logSalesActivity(deps.repos.sales.activity, "owner", "mailbox_connected", `Connected ${provider === "gmail" ? "Gmail" : "Outlook"} mailbox ${profile.email}.`, { now });
  await deps.queue.enqueue("poll_mailbox", { accountId: account.id }, { dedupeKey: `poll:${account.id}`, priority: 5 });
  return account;
}

export async function disconnectMailbox(repos: Repositories, accountId: string, now: () => Date = () => new Date()): Promise<void> {
  const account = await repos.sales.integrations.get(accountId);
  if (!account || (account.provider !== "gmail" && account.provider !== "outlook")) return;
  await repos.sales.integrations.upsert({
    ...account,
    encryptedAccessToken: null,
    encryptedRefreshToken: null,
    status: "disconnected",
    updatedAt: now().toISOString(),
  });
  await logSalesActivity(repos.sales.activity, "owner", "mailbox_disconnected", `Disconnected ${account.accountEmail}. Stored tokens were deleted.`, { now });
}

/**
 * A ready-to-use client for one mailbox, refreshing the access token when it
 * is near expiry. Throws MailboxAuthError (after marking the account) when the
 * owner has to reconnect.
 */
export async function mailboxClient(deps: MailboxDeps, accountId: string): Promise<{ client: MailboxClient; account: IntegrationAccount }> {
  const now = deps.now ?? (() => new Date());
  const account = await deps.repos.sales.integrations.get(accountId);
  if (!account || (account.provider !== "gmail" && account.provider !== "outlook")) throw new Error("That mailbox is no longer connected.");
  if (account.status !== "connected" || !account.encryptedRefreshToken) throw new MailboxAuthError(`${account.accountEmail ?? "The mailbox"} is not connected. Reconnect it on the Inbox page.`);
  if (!deps.box) throw new Error("SALES_TOKEN_ENCRYPTION_KEY is not set, so the stored mailbox token cannot be read.");
  const provider = account.provider;

  const fail = async (message: string) => {
    await deps.repos.sales.integrations.upsert({ ...account, status: "error", lastError: message, updatedAt: now().toISOString() });
    await logSalesActivity(deps.repos.sales.activity, "system", "mailbox_error", `${account.accountEmail}: ${message}`, { level: "error", now });
    return new MailboxAuthError(message);
  };

  let accessToken: string | null = null;
  try {
    const fresh = account.accessExpiresAt && Date.parse(account.accessExpiresAt) - now().getTime() > 120_000;
    if (fresh && account.encryptedAccessToken) accessToken = deps.box.decrypt(account.encryptedAccessToken);
  } catch {
    accessToken = null;
  }
  if (!accessToken) {
    const oauth = oauthFor(provider, deps);
    if (!oauth) throw new Error(`${provider === "gmail" ? "GOOGLE" : "MICROSOFT"}_CLIENT_ID and _CLIENT_SECRET are not set.`);
    let refreshToken: string;
    try {
      refreshToken = deps.box.decrypt(account.encryptedRefreshToken);
    } catch {
      throw await fail("The stored token could not be decrypted (was SALES_TOKEN_ENCRYPTION_KEY changed?). Reconnect the mailbox.");
    }
    try {
      const tokens = await oauth.refresh(refreshToken);
      accessToken = tokens.accessToken;
      await deps.repos.sales.integrations.upsert({
        ...account,
        encryptedAccessToken: deps.box.encrypt(tokens.accessToken),
        // Microsoft rotates refresh tokens; Google usually does not send one.
        encryptedRefreshToken: tokens.refreshToken ? deps.box.encrypt(tokens.refreshToken) : account.encryptedRefreshToken,
        accessExpiresAt: tokens.expiresAt,
        updatedAt: now().toISOString(),
      });
    } catch (error) {
      if (error instanceof MailboxAuthError) throw await fail(error.message);
      throw error;
    }
  }
  return { client: clientFor(provider, accessToken, deps.http), account: (await deps.repos.sales.integrations.get(accountId)) ?? account };
}

export interface PollResult {
  imported: number;
  skipped: number;
  draftsQueued: number;
  message: string;
}

/**
 * Reads new replies from one mailbox. Transient failures throw (the queue
 * retries); a revoked connection is recorded on the account and returned.
 */
export async function pollMailbox(deps: MailboxDeps & { queue: SalesQueue; comms: CommsService }, accountId: string): Promise<PollResult> {
  const now = deps.now ?? (() => new Date());
  const { repos } = deps;
  let client: MailboxClient;
  let account: IntegrationAccount;
  try {
    ({ client, account } = await mailboxClient(deps, accountId));
  } catch (error) {
    if (error instanceof MailboxAuthError) return { imported: 0, skipped: 0, draftsQueued: 0, message: error.message };
    throw error;
  }

  const since = account.syncCursor ?? new Date(now().getTime() - FIRST_LOOKBACK_MS).toISOString();
  let messages: MailMessage[];
  try {
    messages = await client.listInbox(since, 50);
  } catch (error) {
    if (error instanceof MailboxAuthError) {
      await repos.sales.integrations.upsert({ ...account, status: "error", lastError: error.message, updatedAt: now().toISOString() });
      return { imported: 0, skipped: 0, draftsQueued: 0, message: error.message };
    }
    await repos.sales.integrations.upsert({ ...account, lastError: errorMessage(error).slice(0, 500), updatedAt: now().toISOString() });
    throw error;
  }

  const own = (account.accountEmail ?? "").toLowerCase();
  let imported = 0;
  let skipped = 0;
  let draftsQueued = 0;
  let cursor = since;
  for (const message of messages) {
    if (message.receivedAt > cursor) cursor = message.receivedAt;
    const from = normalizeEmail(message.from);
    if (!from || from === own || AUTOMATED_SENDER.test(from)) {
      skipped++;
      continue;
    }
    if (await repos.sales.messageMeta.findByExternal(account.provider, message.externalId)) continue;

    const threadKey = mailboxThreadKey(account.provider, account.id, message.threadId, from);
    const inKnownThread = message.threadId ? (await repos.sales.messageMeta.listThread(threadKey)).length > 0 : false;
    const knownContact = (await repos.communications.list({ channel: "email", destination: from, limit: 1 })).length > 0;
    const leads = await repos.sales.leads.findByEmail(from);
    if (!inKnownThread && !knownContact && leads.length === 0) {
      // Not a sales conversation: not stored, not read further.
      skipped++;
      continue;
    }

    const inbound = await deps.comms.recordInbound({
      channel: "email",
      from,
      body: message.body.slice(0, 50_000) || "(no text — open the message in your mailbox)",
      subject: message.subject,
      providerMessageId: message.externalId,
      provider: account.provider,
      contactName: message.fromName,
    });
    if (leads.length === 1) {
      await repos.communications.update({ ...inbound, leadId: leads[0].id, businessName: leads[0].businessName });
    }
    await repos.sales.messageMeta.upsert({
      communicationId: inbound.id,
      threadKey,
      mailboxAccountId: account.id,
      provider: account.provider,
      externalId: message.externalId,
      externalThreadId: message.threadId,
      rfcMessageId: message.rfcMessageId,
      createdAt: now().toISOString(),
    });
    imported++;
    const { created } = await deps.queue.enqueue("generate_draft", { communicationId: inbound.id }, { dedupeKey: `draft:${inbound.id}`, priority: 3 });
    if (created) draftsQueued++;
  }

  await repos.sales.integrations.upsert({
    ...((await repos.sales.integrations.get(account.id)) ?? account),
    lastSyncAt: now().toISOString(),
    syncCursor: cursor,
    lastError: null,
    status: "connected",
    updatedAt: now().toISOString(),
  });
  if (imported > 0) {
    await logSalesActivity(repos.sales.activity, "system", "mailbox_polled", `${account.accountEmail}: ${imported} new repl${imported === 1 ? "y" : "ies"} read in; ${draftsQueued} queued for a draft.`, { now });
  }
  return { imported, skipped, draftsQueued, message: `${imported} imported, ${skipped} not sales-related, ${draftsQueued} queued for drafting.` };
}

/** Queues a poll for every connected mailbox. Called by the worker cron. */
export async function queueMailboxPolls(repos: Repositories, queue: SalesQueue): Promise<number> {
  let queued = 0;
  for (const account of await listMailboxes(repos)) {
    if (account.status !== "connected") continue;
    const { created } = await queue.enqueue("poll_mailbox", { accountId: account.id }, { dedupeKey: `poll:${account.id}`, maxAttempts: 3 });
    if (created) queued++;
  }
  return queued;
}
