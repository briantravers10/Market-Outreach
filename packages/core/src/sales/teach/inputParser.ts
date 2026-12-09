import { parseInstagramInput } from "../training/instagramUrls";

/**
 * Works out what the owner pasted into the "Teach your AI" box.
 *
 * The owner types or pastes anything — links, a script, an email thread, a
 * thought — and nothing is labelled. This finds every link, says what kind of
 * thing each one points to, and leaves the rest as the owner's own words.
 */

export type TeachLink =
  | { kind: "instagram_account"; url: string; username: string }
  | { kind: "instagram_post"; url: string; shortcode: string; username: string | null; postType: "post" | "reel" | "tv" }
  | { kind: "youtube_video"; url: string; videoId: string }
  | { kind: "youtube_channel"; url: string; handle: string | null; channelId: string | null }
  | { kind: "tiktok_video"; url: string; videoId: string; username: string | null }
  | { kind: "tiktok_account"; url: string; username: string }
  | { kind: "web_page"; url: string };

export interface ParsedTeachInput {
  links: TeachLink[];
  /** The message with the links taken out: the owner's own words. */
  text: string;
}

const URL_PATTERN =
  /\b(?:https?:\/\/[^\s<>"']+|(?:www\.)?(?:instagram\.com|tiktok\.com|youtube\.com|youtu\.be|m\.youtube\.com|vm\.tiktok\.com)\/[^\s<>"']*)/gi;

/** Removes punctuation that ends the sentence a link sits in, not the link. */
function trimTrailing(url: string): string {
  let out = url;
  while (/[).,;:!?'"\]}>]$/.test(out)) {
    // Keep a closing parenthesis that has its opening partner in the URL (Wikipedia-style links).
    if (out.endsWith(")") && (out.match(/\(/g) ?? []).length >= (out.match(/\)/g) ?? []).length) break;
    out = out.slice(0, -1);
  }
  return out;
}

function toUrl(raw: string): URL | null {
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/** A canonical form for deduplication: lowercase host, no tracking parameters, no fragment. */
export function normalizeLink(raw: string): string {
  const url = toUrl(raw);
  if (!url) return raw.trim();
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|igsh$|igshid$|si$|feature$|ref$|is_from_webapp$|sender_device$)/i.test(key)) url.searchParams.delete(key);
  }
  url.hostname = url.hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
  const path = url.pathname.replace(/\/+$/, "");
  const query = url.searchParams.toString();
  return `https://${url.hostname}${path}${query ? `?${query}` : ""}`;
}

export function classifyTeachLink(raw: string): TeachLink | null {
  const url = toUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
  const parts = url.pathname.split("/").filter(Boolean);
  const href = url.toString();

  if (host === "instagram.com" || host.endsWith(".instagram.com")) {
    const parsed = parseInstagramInput(href);
    if (parsed.kind === "account") return { kind: "instagram_account", url: parsed.url, username: parsed.username };
    if (parsed.kind === "post") return { kind: "instagram_post", url: parsed.url, shortcode: parsed.shortcode, username: parsed.username, postType: parsed.postType };
    return { kind: "web_page", url: href };
  }

  if (host === "youtu.be" && parts[0]) return { kind: "youtube_video", url: href, videoId: parts[0].slice(0, 20) };
  if (host === "youtube.com" || host === "music.youtube.com") {
    const v = url.searchParams.get("v");
    if (parts[0] === "watch" && v) return { kind: "youtube_video", url: href, videoId: v.slice(0, 20) };
    if ((parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") && parts[1]) return { kind: "youtube_video", url: href, videoId: parts[1].slice(0, 20) };
    if (parts[0]?.startsWith("@")) return { kind: "youtube_channel", url: href, handle: parts[0].slice(1), channelId: null };
    if (parts[0] === "channel" && parts[1]) return { kind: "youtube_channel", url: href, handle: null, channelId: parts[1] };
    if ((parts[0] === "c" || parts[0] === "user") && parts[1]) return { kind: "youtube_channel", url: href, handle: parts[1], channelId: null };
    return { kind: "web_page", url: href };
  }

  if (host === "tiktok.com" || host === "vm.tiktok.com" || host === "vt.tiktok.com") {
    const userPart = parts.find((p) => p.startsWith("@"));
    const videoIndex = parts.indexOf("video");
    if (videoIndex >= 0 && parts[videoIndex + 1]) {
      return { kind: "tiktok_video", url: href, videoId: parts[videoIndex + 1], username: userPart ? userPart.slice(1) : null };
    }
    // Short share links (vm.tiktok.com/XXXX) resolve to a video.
    if ((host === "vm.tiktok.com" || host === "vt.tiktok.com") && parts[0]) return { kind: "tiktok_video", url: href, videoId: parts[0], username: null };
    if (userPart && parts.length === 1) return { kind: "tiktok_account", url: href, username: userPart.slice(1) };
    return { kind: "web_page", url: href };
  }

  return { kind: "web_page", url: href };
}

export function parseTeachInput(message: string): ParsedTeachInput {
  const links: TeachLink[] = [];
  const seen = new Set<string>();
  const text = message.replace(URL_PATTERN, (match) => {
    const raw = trimTrailing(match);
    const link = classifyTeachLink(raw);
    if (link) {
      const key = normalizeLink(link.url);
      if (!seen.has(key)) {
        seen.add(key);
        links.push(link);
      }
      // Keep the punctuation that was trimmed off, drop the link itself.
      return match.slice(raw.length);
    }
    return match;
  });
  const cleaned = text
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    // Joining punctuation left behind where a link was removed ("<link> — use this when…").
    .replace(/^[\s—–\-:,;|]+/, "")
    .replace(/[\s—–\-:,;|]+$/, "")
    .trim();
  return { links, text: cleaned };
}

export const LINK_KIND_LABELS: Record<TeachLink["kind"], string> = {
  instagram_account: "Instagram account",
  instagram_post: "Instagram post",
  youtube_video: "YouTube video",
  youtube_channel: "YouTube channel",
  tiktok_video: "TikTok video",
  tiktok_account: "TikTok account",
  web_page: "Web page",
};
