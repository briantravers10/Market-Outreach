/**
 * Turning whatever the owner pastes into an Instagram account or post.
 *
 * Accepts "@name", "name", "instagram.com/name", full profile URLs with query
 * strings, and post/reel URLs in both the short (/p/CODE) and the profile-
 * scoped (/name/reel/CODE) forms. Anything else is refused with a reason
 * rather than guessed at, because a wrong guess becomes a source that syncs
 * the wrong account every day.
 */

const RESERVED_PATHS = new Set([
  "p",
  "reel",
  "reels",
  "tv",
  "stories",
  "explore",
  "accounts",
  "direct",
  "about",
  "developer",
  "legal",
  "privacy",
  "web",
]);

const USERNAME = /^[a-z0-9._]{1,30}$/;

export type ParsedInstagramInput =
  | { kind: "account"; username: string; url: string }
  | { kind: "post"; shortcode: string; postType: "post" | "reel" | "tv"; url: string; username: string | null }
  | { kind: "invalid"; reason: string };

export function parseInstagramInput(raw: string): ParsedInstagramInput {
  const input = raw.trim();
  if (!input) return { kind: "invalid", reason: "Paste an Instagram username or URL." };

  const bare = input.replace(/^@/, "").toLowerCase();
  if (!/[/:]/.test(input) && !input.includes("instagram")) {
    if (!USERNAME.test(bare) || bare.startsWith(".") || bare.endsWith(".")) {
      return { kind: "invalid", reason: `"${input}" is not a valid Instagram username.` };
    }
    return { kind: "account", username: bare, url: `https://www.instagram.com/${bare}/` };
  }

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return { kind: "invalid", reason: "That is not a valid URL." };
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
  if (host !== "instagram.com" && host !== "instagr.am") {
    return { kind: "invalid", reason: "That URL is not on instagram.com." };
  }

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length === 0) return { kind: "invalid", reason: "That URL has no account or post in it." };

  const postIndex = parts.findIndex((p) => p === "p" || p === "reel" || p === "reels" || p === "tv");
  if (postIndex !== -1) {
    const shortcode = parts[postIndex + 1];
    if (!shortcode || !/^[A-Za-z0-9_-]{5,}$/.test(shortcode)) {
      return { kind: "invalid", reason: "That post URL is missing its post code." };
    }
    const marker = parts[postIndex];
    const postType = marker === "p" ? "post" : marker === "tv" ? "tv" : "reel";
    const username = postIndex > 0 && USERNAME.test(parts[0].toLowerCase()) ? parts[0].toLowerCase() : null;
    const path = marker === "reels" ? "reel" : marker;
    return { kind: "post", shortcode, postType, username, url: `https://www.instagram.com/${path}/${shortcode}/` };
  }

  const candidate = parts[0].toLowerCase();
  if (RESERVED_PATHS.has(candidate) || !USERNAME.test(candidate)) {
    return { kind: "invalid", reason: `"${parts[0]}" is not an account page.` };
  }
  return { kind: "account", username: candidate, url: `https://www.instagram.com/${candidate}/` };
}
