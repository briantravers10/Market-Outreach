import { createHmac } from "node:crypto";
import { fetchTransport, type SalesHttpTransport } from "./http";

/**
 * The official Meta Graph API, used for one thing: reading the PUBLIC posts of
 * Instagram Business and Creator accounts through Business Discovery.
 *
 * How it works, and its limits (documented so nobody mistakes it for scraping):
 *   - The owner signs in with Facebook Login and grants instagram_basic,
 *     pages_show_list, pages_read_engagement and business_management. Their own
 *     Instagram professional account must be linked to a Facebook Page.
 *   - Business Discovery is then queried AS that account, for another
 *     account's username. It returns caption, type, permalink, timestamp and —
 *     often, not always — a media_url.
 *   - It works only when the target is a Business or Creator account. Personal
 *     accounts cannot be read; the sync says so on the source.
 *   - No endpoint returns audio or a transcript. Speech is only learned when a
 *     media_url is provided AND the owner ticked "may download media", or when
 *     the owner uploads the video or pastes a transcript.
 *   - Until the Meta app passes App Review (Advanced Access), it only works for
 *     people with a role on the app — fine for a single owner.
 */

export const DEFAULT_GRAPH_VERSION = "v23.0";
export const META_SCOPES = ["instagram_basic", "pages_show_list", "pages_read_engagement", "business_management"];

export interface MetaConfig {
  appId: string;
  appSecret: string;
  graphVersion: string;
}

export function metaConfigFromEnv(env: Record<string, string | undefined> = process.env): { config: MetaConfig | null; missing: string[] } {
  const appId = env.META_APP_ID?.trim();
  const appSecret = env.META_APP_SECRET?.trim();
  const missing = [!appId && "META_APP_ID", !appSecret && "META_APP_SECRET"].filter(Boolean) as string[];
  if (missing.length) return { config: null, missing };
  return { config: { appId: appId!, appSecret: appSecret!, graphVersion: env.META_GRAPH_VERSION?.trim() || DEFAULT_GRAPH_VERSION }, missing: [] };
}

export class MetaGraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | null,
    readonly subcode: number | null
  ) {
    super(message);
  }

  /** The token is no longer valid (expired, revoked, password changed): the owner must reconnect. */
  get tokenInvalid(): boolean {
    return this.code === 190 || this.code === 102;
  }

  get rateLimited(): boolean {
    return this.code === 4 || this.code === 17 || this.code === 32 || this.code === 613 || this.status === 429;
  }
}

export interface DiscoveredMedia {
  id: string;
  caption: string | null;
  mediaType: string;
  mediaProductType: string | null;
  permalink: string | null;
  timestamp: string | null;
  mediaUrl: string | null;
  thumbnailUrl: string | null;
}

export interface DiscoveryPage {
  username: string;
  name: string | null;
  mediaCount: number | null;
  media: DiscoveredMedia[];
  nextCursor: string | null;
}

export interface LinkedInstagramAccount {
  igUserId: string;
  username: string | null;
  pageId: string;
  pageName: string | null;
}

export class MetaGraphClient {
  constructor(
    private readonly config: MetaConfig,
    private readonly transport: SalesHttpTransport = fetchTransport
  ) {}

  private base(): string {
    return `https://graph.facebook.com/${this.config.graphVersion}`;
  }

  authorizeUrl(redirectUri: string, state: string): string {
    const params = new URLSearchParams({
      client_id: this.config.appId,
      redirect_uri: redirectUri,
      state,
      response_type: "code",
      scope: META_SCOPES.join(","),
    });
    return `https://www.facebook.com/${this.config.graphVersion}/dialog/oauth?${params.toString()}`;
  }

  /** appsecret_proof ties each call to this app, so a stolen token is useless elsewhere. */
  private proof(token: string): string {
    return createHmac("sha256", this.config.appSecret).update(token).digest("hex");
  }

  private async get<T>(path: string, params: Record<string, string>, token?: string): Promise<T> {
    const query = new URLSearchParams(params);
    if (token) {
      query.set("access_token", token);
      query.set("appsecret_proof", this.proof(token));
    }
    const response = await this.transport(`${this.base()}${path}?${query.toString()}`, { method: "GET" });
    const raw = await response.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // fall through to the error below
    }
    if (!response.ok || !parsed || (parsed as { error?: unknown }).error) {
      const error = (parsed as { error?: { message?: string; code?: number; error_subcode?: number } } | null)?.error;
      throw new MetaGraphError(
        error?.message ?? `Meta API error (HTTP ${response.status}).`,
        response.status,
        typeof error?.code === "number" ? error.code : null,
        typeof error?.error_subcode === "number" ? error.error_subcode : null
      );
    }
    return parsed as T;
  }

  /** Code → short-lived user token → long-lived (~60 day) user token. */
  async exchangeCode(code: string, redirectUri: string): Promise<{ accessToken: string; expiresAt: string | null }> {
    const short = await this.get<{ access_token: string }>("/oauth/access_token", {
      client_id: this.config.appId,
      client_secret: this.config.appSecret,
      redirect_uri: redirectUri,
      code,
    });
    const long = await this.get<{ access_token: string; expires_in?: number }>("/oauth/access_token", {
      grant_type: "fb_exchange_token",
      client_id: this.config.appId,
      client_secret: this.config.appSecret,
      fb_exchange_token: short.access_token,
    });
    return {
      accessToken: long.access_token,
      expiresAt: typeof long.expires_in === "number" ? new Date(Date.now() + long.expires_in * 1000).toISOString() : null,
    };
  }

  async me(token: string): Promise<{ id: string; name: string | null }> {
    const me = await this.get<{ id: string; name?: string }>("/me", { fields: "id,name" }, token);
    return { id: me.id, name: me.name ?? null };
  }

  /** The Instagram professional accounts linked to Pages this person manages. */
  async linkedInstagramAccounts(token: string): Promise<LinkedInstagramAccount[]> {
    const result = await this.get<{
      data?: Array<{ id: string; name?: string; instagram_business_account?: { id: string; username?: string } }>;
    }>("/me/accounts", { fields: "id,name,instagram_business_account{id,username}", limit: "100" }, token);
    return (result.data ?? [])
      .filter((page) => page.instagram_business_account?.id)
      .map((page) => ({
        igUserId: page.instagram_business_account!.id,
        username: page.instagram_business_account!.username ?? null,
        pageId: page.id,
        pageName: page.name ?? null,
      }));
  }

  /** One page (up to 25) of another professional account's public media, newest first. */
  async discover(token: string, igUserId: string, username: string, after: string | null = null): Promise<DiscoveryPage> {
    if (!/^[a-z0-9._]{1,30}$/.test(username)) throw new Error(`"${username}" is not a valid Instagram username.`);
    const mediaFields = "id,caption,media_type,media_product_type,permalink,timestamp,media_url,thumbnail_url";
    const media = after ? `media.after(${after}).limit(25){${mediaFields}}` : `media.limit(25){${mediaFields}}`;
    const result = await this.get<{
      business_discovery?: {
        username: string;
        name?: string;
        media_count?: number;
        media?: {
          data?: Array<{
            id: string;
            caption?: string;
            media_type?: string;
            media_product_type?: string;
            permalink?: string;
            timestamp?: string;
            media_url?: string;
            thumbnail_url?: string;
          }>;
          paging?: { cursors?: { after?: string }; next?: string };
        };
      };
    }>(`/${encodeURIComponent(igUserId)}`, { fields: `business_discovery.username(${username}){username,name,media_count,${media}}` }, token);

    const discovery = result.business_discovery;
    if (!discovery) throw new MetaGraphError(`Instagram returned nothing for @${username}.`, 200, null, null);
    return {
      username: discovery.username,
      name: discovery.name ?? null,
      mediaCount: discovery.media_count ?? null,
      media: (discovery.media?.data ?? []).map((m) => ({
        id: m.id,
        caption: m.caption ?? null,
        mediaType: m.media_type ?? "UNKNOWN",
        mediaProductType: m.media_product_type ?? null,
        permalink: m.permalink ?? null,
        timestamp: m.timestamp ?? null,
        mediaUrl: m.media_url ?? null,
        thumbnailUrl: m.thumbnail_url ?? null,
      })),
      nextCursor: discovery.media?.paging?.next ? discovery.media.paging.cursors?.after ?? null : null,
    };
  }
}

/** Plain-language reasons for the errors an owner will actually see. */
export function explainMetaError(error: unknown, username?: string): string {
  if (!(error instanceof MetaGraphError)) return error instanceof Error ? error.message : String(error);
  if (error.tokenInvalid) return "The Instagram connection has expired or was revoked. Reconnect it on the Instagram page.";
  if (error.rateLimited) return "Instagram's rate limit was reached. The sync will try again later.";
  if (error.code === 110 || /cannot find user|invalid user id/i.test(error.message)) {
    return `@${username ?? "this account"} could not be read. Business Discovery only works for Business and Creator accounts that exist and are public — personal accounts cannot be read. Add its posts by URL with the caption instead.`;
  }
  if (error.code === 10 || error.code === 200) {
    return "Instagram refused the request for lack of permission. Reconnect and grant every permission requested; outside development mode the Meta app needs Advanced Access (App Review).";
  }
  return `Instagram API error: ${error.message}`;
}
