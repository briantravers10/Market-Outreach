import { randomUUID } from "node:crypto";
import { stripHtml } from "../training/documentText";
import { fetchTransport, formBody, type SalesHttpTransport } from "./http";

/**
 * Gmail and Outlook, through their official APIs (Gmail API, Microsoft Graph),
 * with OAuth the owner grants once per mailbox.
 *
 * What is read: only messages that belong to a sales conversation — replies to
 * something we sent, or mail from a lead or someone we have written to. The
 * rest of the inbox is never imported (see mailboxSync.ts).
 *
 * What is sent: only a reply the owner approved, from the same mailbox the
 * customer wrote to, in the same thread (In-Reply-To/References for Gmail,
 * the reply endpoint for Outlook).
 */

export type MailboxProvider = "gmail" | "outlook";

export interface OAuthAppConfig {
  clientId: string;
  clientSecret: string;
  /** Microsoft only: "common", "organizations", "consumers" or a tenant id. */
  tenant?: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
  scope: string | null;
}

export interface MailMessage {
  externalId: string;
  threadId: string | null;
  rfcMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: string;
  fromName: string | null;
  to: string[];
  subject: string | null;
  body: string;
  receivedAt: string;
}

export interface SentMail {
  externalId: string | null;
  threadId: string | null;
  rfcMessageId: string | null;
}

export interface MailboxClient {
  readonly provider: MailboxProvider;
  profileEmail(): Promise<{ email: string; name: string | null }>;
  /** Inbox messages received after `sinceIso`, oldest first, up to `limit`. */
  listInbox(sinceIso: string, limit: number): Promise<MailMessage[]>;
  sendReply(input: {
    to: string;
    subject: string;
    body: string;
    replyTo: { externalId: string; threadId: string | null; rfcMessageId: string | null; references: string[] } | null;
    fromEmail: string;
    fromName: string | null;
  }): Promise<SentMail>;
}

export class MailboxAuthError extends Error {}

export const GMAIL_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
];
export const OUTLOOK_SCOPES = ["offline_access", "openid", "email", "User.Read", "Mail.Read", "Mail.Send"];

export function mailboxConfigFromEnv(
  provider: MailboxProvider,
  env: Record<string, string | undefined> = process.env
): { config: OAuthAppConfig | null; missing: string[] } {
  const prefix = provider === "gmail" ? "GOOGLE" : "MICROSOFT";
  const clientId = env[`${prefix}_CLIENT_ID`]?.trim();
  const clientSecret = env[`${prefix}_CLIENT_SECRET`]?.trim();
  const missing = [!clientId && `${prefix}_CLIENT_ID`, !clientSecret && `${prefix}_CLIENT_SECRET`].filter(Boolean) as string[];
  if (missing.length) return { config: null, missing };
  return { config: { clientId: clientId!, clientSecret: clientSecret!, tenant: env.MICROSOFT_TENANT?.trim() || "common" }, missing: [] };
}

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

export class MailboxOAuth {
  constructor(
    readonly provider: MailboxProvider,
    private readonly config: OAuthAppConfig,
    private readonly transport: SalesHttpTransport = fetchTransport,
    private readonly now: () => Date = () => new Date()
  ) {}

  private tokenUrl(): string {
    return this.provider === "gmail"
      ? "https://oauth2.googleapis.com/token"
      : `https://login.microsoftonline.com/${encodeURIComponent(this.config.tenant ?? "common")}/oauth2/v2.0/token`;
  }

  authorizeUrl(redirectUri: string, state: string): string {
    if (this.provider === "gmail") {
      const params = new URLSearchParams({
        client_id: this.config.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GMAIL_SCOPES.join(" "),
        access_type: "offline",
        // Without prompt=consent Google omits the refresh token on a reconnect.
        prompt: "consent",
        include_granted_scopes: "true",
        state,
      });
      return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    }
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      response_mode: "query",
      scope: OUTLOOK_SCOPES.join(" "),
      state,
    });
    return `https://login.microsoftonline.com/${encodeURIComponent(this.config.tenant ?? "common")}/oauth2/v2.0/authorize?${params.toString()}`;
  }

  private async token(values: Record<string, string>): Promise<TokenSet> {
    const response = await this.transport(this.tokenUrl(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ client_id: this.config.clientId, client_secret: this.config.clientSecret, ...values }),
    });
    const raw = await response.text();
    let parsed: { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string } = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      // handled below
    }
    if (!response.ok || !parsed.access_token) {
      const reason = parsed.error_description ?? parsed.error ?? `HTTP ${response.status}`;
      if (parsed.error === "invalid_grant") throw new MailboxAuthError(`The ${this.provider === "gmail" ? "Google" : "Microsoft"} connection was revoked or expired. Reconnect the mailbox. (${reason})`);
      throw new Error(`Token request failed: ${reason}`);
    }
    return {
      accessToken: parsed.access_token,
      refreshToken: parsed.refresh_token ?? null,
      expiresAt: typeof parsed.expires_in === "number" ? new Date(this.now().getTime() + parsed.expires_in * 1000).toISOString() : null,
      scope: parsed.scope ?? null,
    };
  }

  exchangeCode(code: string, redirectUri: string): Promise<TokenSet> {
    return this.token({ grant_type: "authorization_code", code, redirect_uri: redirectUri, ...(this.provider === "outlook" ? { scope: OUTLOOK_SCOPES.join(" ") } : {}) });
  }

  refresh(refreshToken: string): Promise<TokenSet> {
    return this.token({ grant_type: "refresh_token", refresh_token: refreshToken, ...(this.provider === "outlook" ? { scope: OUTLOOK_SCOPES.join(" ") } : {}) });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function call<T>(transport: SalesHttpTransport, url: string, token: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const response = await transport(url, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${token}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const raw = await response.text();
  if (response.status === 401) throw new MailboxAuthError("The mailbox rejected the access token. Reconnect it if this continues.");
  if (!response.ok) throw new Error(`Mailbox API error (HTTP ${response.status}): ${raw.slice(0, 300)}`);
  return (raw ? JSON.parse(raw) : {}) as T;
}

/** "Name <a@b.c>" → { email, name }. */
export function parseAddress(value: string): { email: string; name: string | null } {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  if (match) return { email: match[2].trim().toLowerCase(), name: match[1].trim() || null };
  return { email: value.trim().toLowerCase(), name: null };
}

/** Removes header-injection characters from anything placed in a header. */
export function headerSafe(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeHeaderWord(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** The customer's new words only: drops the quoted history most clients append. */
export function stripQuotedEmail(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^On .{4,300}wrote:$/.test(t) || /^-{2,}\s*Original Message\s*-{2,}$/i.test(t) || /^_{5,}$/.test(t)) break;
    if (/^From:\s.+/i.test(t) && out.some((l) => l.trim())) break;
    if (t.startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

// ---------------------------------------------------------------------------
// Gmail
// ---------------------------------------------------------------------------

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
  headers?: Array<{ name: string; value: string }>;
}

function decodeB64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function findPart(part: GmailPart, mime: string): string | null {
  if (part.mimeType === mime && part.body?.data) return decodeB64Url(part.body.data);
  for (const child of part.parts ?? []) {
    const found = findPart(child, mime);
    if (found) return found;
  }
  return null;
}

export class GmailClient implements MailboxClient {
  readonly provider = "gmail" as const;
  private readonly base = "https://gmail.googleapis.com/gmail/v1/users/me";

  constructor(
    private readonly accessToken: string,
    private readonly transport: SalesHttpTransport = fetchTransport
  ) {}

  async profileEmail(): Promise<{ email: string; name: string | null }> {
    const profile = await call<{ emailAddress: string }>(this.transport, `${this.base}/profile`, this.accessToken);
    return { email: profile.emailAddress.toLowerCase(), name: null };
  }

  async listInbox(sinceIso: string, limit: number): Promise<MailMessage[]> {
    const after = Math.floor(Date.parse(sinceIso) / 1000);
    const q = `in:inbox after:${after} -from:me`;
    const list = await call<{ messages?: Array<{ id: string }> }>(
      this.transport,
      `${this.base}/messages?${new URLSearchParams({ q, maxResults: String(Math.min(limit, 100)) }).toString()}`,
      this.accessToken
    );
    const messages: MailMessage[] = [];
    for (const { id } of list.messages ?? []) {
      const m = await call<{ id: string; threadId: string; internalDate: string; payload: GmailPart }>(this.transport, `${this.base}/messages/${id}?format=full`, this.accessToken);
      const header = (name: string) => m.payload.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;
      const from = parseAddress(header("From") ?? "");
      const plain = findPart(m.payload, "text/plain");
      const html = plain ? null : findPart(m.payload, "text/html");
      messages.push({
        externalId: m.id,
        threadId: m.threadId,
        rfcMessageId: header("Message-ID") ?? header("Message-Id"),
        inReplyTo: header("In-Reply-To"),
        references: (header("References") ?? "").split(/\s+/).filter(Boolean),
        from: from.email,
        fromName: from.name,
        to: (header("To") ?? "").split(",").map((a) => parseAddress(a).email).filter(Boolean),
        subject: header("Subject"),
        body: stripQuotedEmail(plain ?? (html ? stripHtml(html) : "")),
        receivedAt: new Date(Number(m.internalDate)).toISOString(),
      });
    }
    return messages.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  }

  async sendReply(input: Parameters<MailboxClient["sendReply"]>[0]): Promise<SentMail> {
    const domain = input.fromEmail.split("@")[1] ?? "localhost";
    const messageId = `<${randomUUID()}@${domain}>`;
    const headers = [
      `From: ${input.fromName ? `${encodeHeaderWord(headerSafe(input.fromName))} <${headerSafe(input.fromEmail)}>` : headerSafe(input.fromEmail)}`,
      `To: ${headerSafe(input.to)}`,
      `Subject: ${encodeHeaderWord(headerSafe(input.subject))}`,
      `Message-ID: ${messageId}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
    ];
    if (input.replyTo?.rfcMessageId) {
      headers.push(`In-Reply-To: ${headerSafe(input.replyTo.rfcMessageId)}`);
      headers.push(`References: ${headerSafe([...input.replyTo.references, input.replyTo.rfcMessageId].join(" "))}`);
    }
    const mime = `${headers.join("\r\n")}\r\n\r\n${Buffer.from(input.body, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n")}`;
    const raw = Buffer.from(mime, "utf8").toString("base64url");
    const sent = await call<{ id: string; threadId: string }>(this.transport, `${this.base}/messages/send`, this.accessToken, {
      method: "POST",
      body: { raw, ...(input.replyTo?.threadId ? { threadId: input.replyTo.threadId } : {}) },
    });
    return { externalId: sent.id, threadId: sent.threadId, rfcMessageId: messageId };
  }
}

// ---------------------------------------------------------------------------
// Outlook (Microsoft Graph)
// ---------------------------------------------------------------------------

interface GraphMessage {
  id: string;
  conversationId?: string;
  internetMessageId?: string;
  subject?: string;
  from?: { emailAddress?: { address?: string; name?: string } };
  toRecipients?: Array<{ emailAddress?: { address?: string } }>;
  receivedDateTime?: string;
  body?: { contentType?: string; content?: string };
  internetMessageHeaders?: Array<{ name: string; value: string }>;
}

export class OutlookClient implements MailboxClient {
  readonly provider = "outlook" as const;
  private readonly base = "https://graph.microsoft.com/v1.0/me";

  constructor(
    private readonly accessToken: string,
    private readonly transport: SalesHttpTransport = fetchTransport
  ) {}

  async profileEmail(): Promise<{ email: string; name: string | null }> {
    const me = await call<{ mail?: string; userPrincipalName?: string; displayName?: string }>(this.transport, `${this.base}?$select=mail,userPrincipalName,displayName`, this.accessToken);
    return { email: (me.mail ?? me.userPrincipalName ?? "").toLowerCase(), name: me.displayName ?? null };
  }

  async listInbox(sinceIso: string, limit: number): Promise<MailMessage[]> {
    const params = new URLSearchParams({
      $filter: `receivedDateTime gt ${new Date(sinceIso).toISOString()}`,
      $orderby: "receivedDateTime asc",
      $top: String(Math.min(limit, 50)),
      $select: "id,conversationId,internetMessageId,subject,from,toRecipients,receivedDateTime,body,internetMessageHeaders",
    });
    const result = await call<{ value?: GraphMessage[] }>(this.transport, `${this.base}/mailFolders/inbox/messages?${params.toString()}`, this.accessToken, {
      headers: { prefer: 'outlook.body-content-type="text"' },
    });
    return (result.value ?? []).map((m) => {
      const header = (name: string) => m.internetMessageHeaders?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;
      const content = m.body?.content ?? "";
      return {
        externalId: m.id,
        threadId: m.conversationId ?? null,
        rfcMessageId: m.internetMessageId ?? null,
        inReplyTo: header("In-Reply-To"),
        references: (header("References") ?? "").split(/\s+/).filter(Boolean),
        from: (m.from?.emailAddress?.address ?? "").toLowerCase(),
        fromName: m.from?.emailAddress?.name ?? null,
        to: (m.toRecipients ?? []).map((r) => (r.emailAddress?.address ?? "").toLowerCase()).filter(Boolean),
        subject: m.subject ?? null,
        body: stripQuotedEmail(m.body?.contentType === "html" ? stripHtml(content) : content),
        receivedAt: m.receivedDateTime ?? new Date().toISOString(),
      };
    });
  }

  async sendReply(input: Parameters<MailboxClient["sendReply"]>[0]): Promise<SentMail> {
    if (input.replyTo) {
      // The reply endpoint keeps the conversation, recipients' thread and headers.
      await call(this.transport, `${this.base}/messages/${encodeURIComponent(input.replyTo.externalId)}/reply`, this.accessToken, {
        method: "POST",
        body: { message: { toRecipients: [{ emailAddress: { address: input.to } }] }, comment: input.body },
      });
      return { externalId: null, threadId: input.replyTo.threadId, rfcMessageId: null };
    }
    await call(this.transport, `${this.base}/sendMail`, this.accessToken, {
      method: "POST",
      body: {
        message: { subject: input.subject, body: { contentType: "Text", content: input.body }, toRecipients: [{ emailAddress: { address: input.to } }] },
        saveToSentItems: true,
      },
    });
    return { externalId: null, threadId: null, rfcMessageId: null };
  }
}
