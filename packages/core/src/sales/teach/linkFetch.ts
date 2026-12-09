import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { stripHtml } from "../training/documentText";

/**
 * Reading what a link points to, using only what the site makes public.
 *
 *   - Web pages and articles: fetched like a browser would, after checking the
 *     site's robots.txt; refused if the site asks automated readers to stay out.
 *   - YouTube: the public oEmbed endpoint gives the title; with YOUTUBE_API_KEY
 *     the official Data API gives the description and a channel's uploads.
 *     Captions of other people's videos are not available to apps, so they are
 *     never scraped — the owner is asked to upload the video or paste the
 *     transcript instead.
 *   - TikTok: the public oEmbed endpoint gives the caption and author. Listing
 *     an account's videos is not offered to apps.
 *
 * Every URL the owner pastes is untrusted: only http(s), no credentials, and
 * never an address on a private network (checked after DNS resolution and on
 * every redirect), so a pasted link cannot be used to reach internal services.
 */

export interface FetchedResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type LinkFetcher = (url: string, init: { headers: Record<string, string> }) => Promise<FetchedResponse>;
export type HostResolver = (hostname: string) => Promise<string[]>;

export interface LinkFetchDeps {
  fetcher?: LinkFetcher;
  resolve?: HostResolver;
  youtubeApiKey?: string | null;
}

/** A read that cannot succeed by retrying: the owner needs to supply the content another way. */
export class LinkUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkUnavailableError";
  }
}

const USER_AGENT = "MarketOutreachSalesTrainer/1.0 (+reads pages its owner submits for training)";
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 60_000;

const defaultFetcher: LinkFetcher = async (url, init) => {
  const response = await fetch(url, { headers: init.headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_PAGE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new LinkUnavailableError("That page is too large to read (over 2 MB). Paste the part that matters instead.");
  }
  return {
    status: response.status,
    headers: response.headers,
    text: async () => {
      const buffer = new Uint8Array(await response.arrayBuffer());
      return new TextDecoder("utf-8", { fatal: false }).decode(buffer.slice(0, MAX_PAGE_BYTES));
    },
  };
};

const defaultResolver: HostResolver = async (hostname) => (await lookup(hostname, { all: true })).map((r) => r.address);

/** True for loopback, private, link-local, carrier-grade NAT, multicast and reserved ranges. */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(lower);
  }
  return true;
}

/** Refuses URLs that are not public http(s) addresses. */
export async function assertPublicUrl(raw: string, resolve: HostResolver = defaultResolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LinkUnavailableError("That link is not a valid web address.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new LinkUnavailableError("Only http and https links can be read.");
  if (url.username || url.password) throw new LinkUnavailableError("Links with a username or password in them are not read.");
  if (url.port && !["80", "443", "8080", "8443"].includes(url.port)) throw new LinkUnavailableError("Links to unusual ports are not read.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".") && !isIP(host)) {
    throw new LinkUnavailableError("That link points to a private address, so it was not read.");
  }
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => {
    throw new LinkUnavailableError(`${host} could not be found. Check the link.`);
  });
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new LinkUnavailableError("That link points to a private network address, so it was not read.");
  }
  return url;
}

/**
 * Whether robots.txt lets a general crawler read this path. A missing or
 * unreadable robots.txt allows it, as crawlers conventionally treat it.
 */
export function robotsAllows(robotsTxt: string, path: string): boolean {
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> = [];
  let current: { agents: string[]; rules: Array<{ allow: boolean; path: string }> } | null = null;
  let lastWasAgent = false;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    const match = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const field = match[1].toLowerCase();
    const value = match[2].trim();
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((field === "allow" || field === "disallow") && current) {
      lastWasAgent = false;
      if (value) current.rules.push({ allow: field === "allow", path: value });
    } else {
      lastWasAgent = false;
    }
  }
  const ours = groups.filter((g) => g.agents.some((a) => a.startsWith("marketoutreach")));
  const applicable = ours.length ? ours : groups.filter((g) => g.agents.includes("*"));
  let best: { allow: boolean; length: number } | null = null;
  for (const group of applicable) {
    for (const rule of group.rules) {
      const pattern = rule.path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$");
      if (new RegExp(`^${pattern}`).test(path)) {
        if (!best || rule.path.length > best.length || (rule.path.length === best.length && rule.allow)) {
          best = { allow: rule.allow, length: rule.path.length };
        }
      }
    }
  }
  return best ? best.allow : true;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

/** The readable text of an HTML page: the article or main element when there is one, without navigation and boilerplate. */
export function readableText(html: string): { title: string | null; description: string | null; text: string } {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i)?.[1];
  const description =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1] ??
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i)?.[1] ??
    null;
  let body = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ");
  const main = body.match(/<article[\s\S]*?<\/article>/i)?.[0] ?? body.match(/<main[\s\S]*?<\/main>/i)?.[0];
  if (main) body = main;
  body = body.replace(/<(nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, " ");
  const text = decodeEntities(stripHtml(body)).slice(0, MAX_TEXT_CHARS);
  return {
    title: (ogTitle ?? title) ? decodeEntities((ogTitle ?? title)!).replace(/\s+/g, " ").trim().slice(0, 200) : null,
    description: description ? decodeEntities(description).trim().slice(0, 1000) : null,
    text,
  };
}

/** Fetches a public page, following up to three redirects and re-checking each hop. */
async function fetchPublic(rawUrl: string, deps: LinkFetchDeps, accept: string): Promise<{ response: FetchedResponse; url: URL }> {
  const fetcher = deps.fetcher ?? defaultFetcher;
  let url = await assertPublicUrl(rawUrl, deps.resolve);
  for (let hop = 0; hop < 4; hop++) {
    let response: FetchedResponse;
    try {
      response = await fetcher(url.toString(), { headers: { "user-agent": USER_AGENT, accept } });
    } catch (error) {
      if (error instanceof LinkUnavailableError) throw error;
      throw new Error(`Could not reach ${url.hostname}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new LinkUnavailableError("The page redirected without saying where to.");
      url = await assertPublicUrl(new URL(location, url).toString(), deps.resolve);
      continue;
    }
    return { response, url };
  }
  throw new LinkUnavailableError("The page redirected too many times.");
}

export interface FetchedWebPage {
  url: string;
  title: string | null;
  description: string | null;
  text: string;
}

export async function fetchWebPage(rawUrl: string, deps: LinkFetchDeps = {}): Promise<FetchedWebPage> {
  const target = await assertPublicUrl(rawUrl, deps.resolve);

  // robots.txt: a "please don't" is respected; an unreachable file is not a refusal.
  try {
    const { response } = await fetchPublic(`${target.protocol}//${target.host}/robots.txt`, deps, "text/plain");
    if (response.status === 200) {
      const robots = await response.text();
      if (!robotsAllows(robots, target.pathname + target.search)) {
        throw new LinkUnavailableError(
          `${target.hostname} asks automated tools not to read this page, so it was not read. Paste the article's text, or save it as a PDF and attach it.`
        );
      }
    }
  } catch (error) {
    if (error instanceof LinkUnavailableError && /asks automated tools/.test(error.message)) throw error;
  }

  const { response, url } = await fetchPublic(target.toString(), deps, "text/html,application/xhtml+xml,text/plain;q=0.8");
  if (response.status === 401 || response.status === 403) {
    throw new LinkUnavailableError(`${url.hostname} did not let the page be read (it may need a login or block automated readers). Paste the text, or attach it as a PDF.`);
  }
  if (response.status === 404 || response.status === 410) throw new LinkUnavailableError("That page does not exist (not found). Check the link.");
  if (response.status === 429 || response.status >= 500) {
    // Temporary: the queue retries with backoff.
    throw new Error(`${url.hostname} answered HTTP ${response.status}; will try again later.`);
  }
  if (response.status !== 200) throw new LinkUnavailableError(`${url.hostname} answered HTTP ${response.status}.`);
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  if (type && !type.includes("html") && !type.startsWith("text/")) {
    throw new LinkUnavailableError(
      type.includes("pdf")
        ? "That link is a PDF. Download it and attach it here, and it will be read in full."
        : `That link is not a web page (${type.split(";")[0]}). Download it and attach it instead.`
    );
  }
  const body = await response.text();
  const page = type.includes("html") || /<html|<body/i.test(body.slice(0, 2000)) ? readableText(body) : { title: null, description: null, text: body.slice(0, MAX_TEXT_CHARS) };
  const words = page.text.split(/\s+/).filter(Boolean).length;
  if (words < 60) {
    throw new LinkUnavailableError(
      `Only ${words} words could be read from that page — it is probably built by JavaScript, behind a login, or mostly images. Paste the article's text, or attach a PDF or screenshot.`
    );
  }
  return { url: url.toString(), title: page.title, description: page.description, text: page.text };
}

// ---------------------------------------------------------------------------
// Video platforms (official, public endpoints only)
// ---------------------------------------------------------------------------

export interface VideoInfo {
  title: string | null;
  author: string | null;
  /** The publicly listed description or caption — not what is said in the video. */
  description: string | null;
  publishedAt: string | null;
}

async function getJson(url: string, deps: LinkFetchDeps): Promise<{ status: number; data: Record<string, unknown> | null }> {
  const fetcher = deps.fetcher ?? defaultFetcher;
  let response: FetchedResponse;
  try {
    response = await fetcher(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" } });
  } catch (error) {
    throw new Error(`Could not reach ${new URL(url).hostname}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.status === 429 || response.status >= 500) throw new Error(`${new URL(url).hostname} answered HTTP ${response.status}; will try again later.`);
  if (response.status !== 200) return { status: response.status, data: null };
  try {
    return { status: 200, data: JSON.parse(await response.text()) as Record<string, unknown> };
  } catch {
    return { status: 200, data: null };
  }
}

const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

export async function youtubeVideoInfo(videoId: string, pageUrl: string, deps: LinkFetchDeps = {}): Promise<VideoInfo> {
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) throw new LinkUnavailableError("That does not look like a YouTube video link.");
  const info: VideoInfo = { title: null, author: null, description: null, publishedAt: null };
  if (deps.youtubeApiKey) {
    const api = await getJson(
      `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(deps.youtubeApiKey)}`,
      deps
    );
    const item = (api.data?.items as Array<{ snippet?: Record<string, unknown> }> | undefined)?.[0];
    if (api.status === 200 && !item) throw new LinkUnavailableError("YouTube says that video does not exist or is private.");
    if (item?.snippet) {
      info.title = str(item.snippet.title);
      info.author = str(item.snippet.channelTitle);
      info.description = str(item.snippet.description);
      info.publishedAt = str(item.snippet.publishedAt);
      return info;
    }
  }
  const oembed = await getJson(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`, deps);
  if (oembed.status === 401 || oembed.status === 403) throw new LinkUnavailableError("That YouTube video is private or cannot be embedded, so nothing about it could be read.");
  if (oembed.status === 404 || oembed.status === 400) throw new LinkUnavailableError("YouTube says that video does not exist.");
  info.title = str(oembed.data?.title);
  info.author = str(oembed.data?.author_name);
  void pageUrl;
  return info;
}

export async function tiktokVideoInfo(pageUrl: string, deps: LinkFetchDeps = {}): Promise<VideoInfo> {
  const oembed = await getJson(`https://www.tiktok.com/oembed?url=${encodeURIComponent(pageUrl)}`, deps);
  if (oembed.status !== 200 || !oembed.data) {
    throw new LinkUnavailableError("TikTok did not share anything about that video (it may be private or removed).");
  }
  // TikTok's oEmbed "title" is the video's caption.
  return { title: str(oembed.data.author_name) ? `@${String(oembed.data.author_unique_id ?? oembed.data.author_name)} on TikTok` : "TikTok video", author: str(oembed.data.author_name), description: str(oembed.data.title), publishedAt: null };
}

export interface ChannelVideo {
  videoId: string;
  title: string | null;
  description: string | null;
  publishedAt: string | null;
}

/** The most recent uploads of a YouTube channel, via the official Data API. Needs YOUTUBE_API_KEY. */
export async function youtubeChannelUploads(
  channel: { handle: string | null; channelId: string | null },
  deps: LinkFetchDeps,
  limit = 25
): Promise<{ channelTitle: string | null; videos: ChannelVideo[] }> {
  if (!deps.youtubeApiKey) {
    throw new LinkUnavailableError("Reading a whole YouTube channel needs a YouTube Data API key (YOUTUBE_API_KEY). Until one is set, paste the links of the videos you want me to learn from.");
  }
  const key = encodeURIComponent(deps.youtubeApiKey);
  const lookupParam = channel.channelId ? `id=${encodeURIComponent(channel.channelId)}` : `forHandle=${encodeURIComponent(`@${channel.handle ?? ""}`)}`;
  const channels = await getJson(`https://www.googleapis.com/youtube/v3/channels?part=contentDetails,snippet&${lookupParam}&key=${key}`, deps);
  const found = (channels.data?.items as Array<Record<string, any>> | undefined)?.[0];
  if (!found) throw new LinkUnavailableError("YouTube could not find that channel.");
  const uploads = found.contentDetails?.relatedPlaylists?.uploads as string | undefined;
  if (!uploads) throw new LinkUnavailableError("That channel has no public uploads.");
  const list = await getJson(
    `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=${Math.min(50, Math.max(1, limit))}&playlistId=${encodeURIComponent(uploads)}&key=${key}`,
    deps
  );
  const videos = ((list.data?.items as Array<Record<string, any>> | undefined) ?? [])
    .map((item) => ({
      videoId: String(item.snippet?.resourceId?.videoId ?? ""),
      title: str(item.snippet?.title),
      description: str(item.snippet?.description),
      publishedAt: str(item.snippet?.publishedAt),
    }))
    .filter((v) => v.videoId);
  return { channelTitle: str(found.snippet?.title), videos };
}
