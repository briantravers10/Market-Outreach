/**
 * Phase 2 test suite: Instagram through the official Graph API.
 *
 *   npm run test-sales-instagram
 *
 * Meta's API is replaced by a scripted transport, so this proves the request
 * shapes, the token handling and every sync outcome without a network call or
 * a real account. It does NOT prove Meta will grant this app access — that
 * needs a real Meta app and App Review, as the documentation says.
 */
import { randomBytes } from "node:crypto";
import {
  MetaGraphClient,
  SecretBox,
  connectInstagram,
  createSalesContext,
  disconnectInstagram,
  explainMetaError,
  MetaGraphError,
  parseEncryptionKey,
  processTrainingItem,
  signState,
  verifyState,
  type SalesHttpTransport,
} from "@market-outreach/core";
import { FakeLlm, FakeTranscriber, check, finish, freshRepositories, gatewayWith, section } from "./lib/salesTestKit";

type Route = (url: URL) => { status?: number; body: unknown } | null;

function scripted(routes: Route[]): SalesHttpTransport & { calls: URL[] } {
  const calls: URL[] = [];
  const transport = (async (raw: string) => {
    const url = new URL(raw);
    calls.push(url);
    for (const route of routes) {
      const hit = route(url);
      if (hit) {
        const status = hit.status ?? 200;
        return { ok: status < 400, status, text: async () => JSON.stringify(hit.body) };
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: `unrouted ${url.pathname}`, code: 803 } }) };
  }) as unknown as SalesHttpTransport & { calls: URL[] };
  transport.calls = calls;
  return transport;
}

const media = (id: string, shortcode: string, extra: Record<string, unknown> = {}) => ({
  id,
  caption: `Tip ${id}: never discount on the first call, ask what no-shows cost them.`,
  media_type: "VIDEO",
  media_product_type: "REELS",
  permalink: `https://www.instagram.com/reel/${shortcode}/`,
  timestamp: "2026-11-30T12:00:00+0000",
  ...extra,
});

async function main() {
  section("Token encryption");
  const keyHex = randomBytes(32).toString("hex");
  check("hex key accepted", parseEncryptionKey(keyHex)?.length === 32);
  check("base64 key accepted", parseEncryptionKey(randomBytes(32).toString("base64"))?.length === 32);
  check("short key refused", parseEncryptionKey("abc") === null);
  const box = new SecretBox(parseEncryptionKey(keyHex)!);
  const sealed = box.encrypt("EAAB-secret-token");
  check("ciphertext does not contain the token", !sealed.includes("secret-token"));
  check("round trip", box.decrypt(sealed) === "EAAB-secret-token");
  check("two encryptions differ (random IV)", box.encrypt("x") !== box.encrypt("x"));
  const tampered = sealed.slice(0, -2) + (sealed.endsWith("A") ? "BB" : "AA");
  let tamperFailed = false;
  try {
    box.decrypt(tampered);
  } catch {
    tamperFailed = true;
  }
  check("tampered ciphertext is rejected", tamperFailed);
  const otherBox = new SecretBox(randomBytes(32));
  let wrongKeyFailed = false;
  try {
    otherBox.decrypt(sealed);
  } catch {
    wrongKeyFailed = true;
  }
  check("another key cannot decrypt", wrongKeyFailed);

  section("OAuth state");
  const state = signState("s3cret", { provider: "instagram", nonce: "n1", expiresAt: Date.now() + 60_000 });
  check("valid state verifies", verifyState("s3cret", state, { provider: "instagram", nonce: "n1" }));
  check("wrong cookie nonce fails", !verifyState("s3cret", state, { provider: "instagram", nonce: "n2" }));
  check("missing cookie fails", !verifyState("s3cret", state, { provider: "instagram", nonce: undefined }));
  check("other provider fails", !verifyState("s3cret", state, { provider: "gmail", nonce: "n1" }));
  check("other secret fails", !verifyState("other", state, { provider: "instagram", nonce: "n1" }));
  const expired = signState("s3cret", { provider: "instagram", nonce: "n1", expiresAt: Date.now() - 1 });
  check("expired state fails", !verifyState("s3cret", expired, { provider: "instagram", nonce: "n1" }));
  check("garbage fails", !verifyState("s3cret", "abc.def", { provider: "instagram", nonce: "n1" }));

  section("Graph client requests");
  const config = { appId: "123", appSecret: "appsecret", graphVersion: "v23.0" };
  const authUrl = new URL(new MetaGraphClient(config).authorizeUrl("https://app.example/api/integrations/instagram/callback", "STATE"));
  check("authorize URL is Facebook Login", authUrl.hostname === "www.facebook.com" && authUrl.pathname === "/v23.0/dialog/oauth");
  check("it asks for the Business Discovery permissions", (authUrl.searchParams.get("scope") ?? "").includes("instagram_basic") && (authUrl.searchParams.get("scope") ?? "").includes("pages_read_engagement"));
  check("it carries the state", authUrl.searchParams.get("state") === "STATE");

  const repos = freshRepositories();
  const env = { META_APP_ID: "123", META_APP_SECRET: "appsecret", SALES_TOKEN_ENCRYPTION_KEY: keyHex };

  let discoveryPages: Record<string, { status?: number; body: unknown }> = {};
  const transport = scripted([
    (u) => (u.pathname.endsWith("/oauth/access_token") && u.searchParams.get("code") ? { body: { access_token: "SHORT" } } : null),
    (u) => (u.pathname.endsWith("/oauth/access_token") && u.searchParams.get("grant_type") === "fb_exchange_token" ? { body: { access_token: "LONG-TOKEN", expires_in: 5_184_000 } } : null),
    (u) => (u.pathname.endsWith("/me") ? { body: { id: "fb-1", name: "Owner" } } : null),
    (u) =>
      u.pathname.endsWith("/me/accounts")
        ? { body: { data: [{ id: "page-0", name: "No IG page" }, { id: "page-1", name: "Trellis", instagram_business_account: { id: "1784", username: "trellis" } }] } }
        : null,
    (u) => {
      if (!u.pathname.endsWith("/1784")) return null;
      const fields = u.searchParams.get("fields") ?? "";
      const name = /business_discovery\.username\(([^)]+)\)/.exec(fields)?.[1] ?? "";
      const after = /media\.after\(([^)]+)\)/.exec(fields)?.[1] ?? "first";
      return discoveryPages[`${name}:${after}`] ?? { status: 400, body: { error: { message: "Invalid user id", code: 110 } } };
    },
  ]);

  const llm = new FakeLlm(() => ({ is_sales_content: true, summary: "s", visual_notes: "", injection_attempt_noted: false, techniques: [] }));
  const gateway = await gatewayWith(repos, { llm, transcriber: new FakeTranscriber("Ask about no-shows before price."), capDollars: 10 });
  let ctx = await createSalesContext({ repos, env, gateway, fileStore: null, http: transport });
  check("Meta client is built from META_APP_ID/SECRET", ctx.meta !== null && ctx.metaMissing.length === 0);
  check("missing app credentials are named", (await createSalesContext({ repos, env: {}, gateway, fileStore: null })).metaMissing.join() === "META_APP_ID,META_APP_SECRET");

  section("Before connecting");
  const coach = await ctx.training.addInstagram("@closingcoach", { allowMediaDownload: true });
  const coachId = coach.ok ? coach.sourceId : "";
  const personal = await ctx.training.addInstagram("@someperson");
  const manualReel = await ctx.training.addInstagram("https://www.instagram.com/reel/SHORTB/", { caption: "Pasted by hand earlier." });
  check("account waits for the connection", (await repos.sales.training.getSource(coachId))?.status === "needs_connection");
  const premature = await ctx.handlers.sync_instagram_source!({ payload: { sourceId: coachId } } as never);
  check("a sync without a connection says so and changes nothing", String(premature).includes("No Instagram professional account"));

  section("Connecting");
  const noLinked = scripted([
    (u) => (u.pathname.endsWith("/oauth/access_token") ? { body: { access_token: "T", expires_in: 100 } } : null),
    (u) => (u.pathname.endsWith("/me") ? { body: { id: "fb-1" } } : null),
    (u) => (u.pathname.endsWith("/me/accounts") ? { body: { data: [{ id: "page-0", name: "Plain page" }] } } : null),
  ]);
  let noLinkedError = "";
  try {
    await connectInstagram({ repos: repos.sales, client: new MetaGraphClient(config, noLinked), box, training: ctx.training, code: "c", redirectUri: "https://x/cb" });
  } catch (error) {
    noLinkedError = (error as Error).message;
  }
  check("no linked professional account is explained", noLinkedError.includes("Business or Creator"));
  check("and nothing was stored", (await repos.sales.integrations.list("instagram")).length === 0);

  const connected = await connectInstagram({ repos: repos.sales, client: ctx.meta!, box, training: ctx.training, code: "CODE", redirectUri: "https://x/cb" });
  check("connected as the linked account", connected.account.externalUserId === "1784" && connected.account.displayName === "@trellis");
  check("the token is stored encrypted", Boolean(connected.account.encryptedAccessToken) && !connected.account.encryptedAccessToken!.includes("LONG-TOKEN"));
  check("and decrypts to the long-lived token", box.decrypt(connected.account.encryptedAccessToken!) === "LONG-TOKEN");
  check("expiry recorded (~60 days)", Date.parse(connected.account.accessExpiresAt ?? "") > Date.now() + 50 * 86400_000);
  check("waiting sources are queued to sync", connected.syncsQueued === 2 && (await repos.sales.training.getSource(coachId))?.status === "pending");
  const proofCall = transport.calls.find((u) => u.pathname.endsWith("/me"));
  check("every authenticated call carries appsecret_proof", Boolean(proofCall?.searchParams.get("appsecret_proof")));

  section("First sync");
  ctx = await createSalesContext({ repos, env, gateway, fileStore: null, http: transport });
  check("context sees the connection", ctx.instagramConnected);
  discoveryPages = {
    "closingcoach:first": {
      body: {
        business_discovery: {
          username: "closingcoach",
          media_count: 4,
          media: {
            data: [
              media("m1", "SHORTA"),
              media("m2", "SHORTB"),
              media("m3", "SHORTC", { caption: undefined, media_url: "https://scontent.cdninstagram.com/v/m3.mp4" }),
              media("m4", "SHORTD", { caption: undefined, media_type: "IMAGE", media_product_type: "FEED", permalink: "https://www.instagram.com/p/SHORTD/" }),
            ],
            paging: { cursors: { after: "CUR1" }, next: "https://graph…" },
          },
        },
      },
    },
    "closingcoach:CUR1": {
      body: { business_discovery: { username: "closingcoach", media: { data: [media("m5", "SHORTE", { caption: undefined })] } } },
    },
  };
  const first = await ctx.handlers.sync_instagram_source!({ payload: { sourceId: coachId } } as never);
  check("first sync reads two pages", String(first).includes("4 new post(s) of 5 checked"), String(first));
  const items = await repos.sales.training.listItems({ sourceId: coachId, limit: 50 });
  const byKey = new Map(items.map((i) => [i.dedupeKey, i]));
  check("a captioned reel is queued", byKey.get("ig:SHORTA")?.status === "queued" && byKey.get("ig:SHORTA")?.coverage === "caption_only");
  check("the reel already added by hand is not duplicated", !byKey.has("ig:SHORTB"));
  check("an uncaptioned video with a file is queued for transcription", byKey.get("ig:SHORTC")?.status === "queued" && Boolean(byKey.get("ig:SHORTC")?.mediaUrl));
  check("an uncaptioned image asks for input", byKey.get("ig:SHORTD")?.status === "needs_input");
  check("an uncaptioned video with no file asks for a transcript", byKey.get("ig:SHORTE")?.status === "needs_input" && (byKey.get("ig:SHORTE")?.error ?? "").includes("no downloadable video"));
  const coachSource = await repos.sales.training.getSource(coachId);
  check("source is active with timestamps", coachSource?.status === "active" && Boolean(coachSource.lastCheckedAt) && Boolean(coachSource.lastSuccessAt));
  check("source counts what was found", coachSource?.itemsFound === 4);
  check("manual reel still belongs to its own source", manualReel.ok && (await repos.sales.training.getItemByDedupeKey("ig:SHORTB"))?.sourceId === manualReel.sourceId);

  section("Transcribing a synced video");
  let fetched = "";
  const videoItem = byKey.get("ig:SHORTC")!;
  await processTrainingItem(
    {
      repos: repos.sales,
      gateway,
      kb: ctx.kb,
      queue: ctx.queue,
      fileStore: null,
      fetchMedia: async (url) => {
        fetched = url;
        return { data: new Uint8Array([1, 2, 3]), mimeType: "video/mp4" };
      },
    },
    videoItem.id
  );
  const transcribed = await repos.sales.training.getItem(videoItem.id);
  check("the Instagram video was downloaded (permission given)", fetched.includes("cdninstagram.com"));
  check("and transcribed", transcribed?.transcript === "Ask about no-shows before price." && transcribed.coverage === "transcript");

  await repos.sales.training.updateSource({ ...(await repos.sales.training.getSource(coachId))!, allowMediaDownload: false });
  await repos.sales.training.updateItem({ ...transcribed!, status: "queued", transcript: null, coverage: "unknown" });
  fetched = "";
  await processTrainingItem({ repos: repos.sales, gateway, kb: ctx.kb, queue: ctx.queue, fileStore: null, fetchMedia: async () => { fetched = "x"; return { data: new Uint8Array(), mimeType: "video/mp4" }; } }, videoItem.id);
  check("without permission the video is never downloaded", fetched === "");
  check("and the item says how to fix it", (await repos.sales.training.getItem(videoItem.id))?.status === "needs_input");

  section("Later syncs");
  discoveryPages["closingcoach:first"] = {
    body: {
      business_discovery: {
        username: "closingcoach",
        media: { data: [media("m9", "SHORTZ"), media("m1", "SHORTA")], paging: { cursors: { after: "CUR1" }, next: "x" } },
      },
    },
  };
  const callsBefore = transport.calls.length;
  const second = await ctx.handlers.sync_instagram_source!({ payload: { sourceId: coachId } } as never);
  check("only the new post is added", String(second).includes("1 new post(s) of 2"), String(second));
  check("it stops paging at the first known post", transport.calls.length - callsBefore === 1);

  section("Accounts that cannot be read");
  const personalId = personal.ok ? personal.sourceId : "";
  const personalResult = await ctx.handlers.sync_instagram_source!({ payload: { sourceId: personalId } } as never);
  const personalSource = await repos.sales.training.getSource(personalId);
  check("a personal account is recorded as an error, not retried forever", personalSource?.status === "error" && String(personalResult).includes("Business and Creator"));
  check("and checked time is still recorded", Boolean(personalSource?.lastCheckedAt));

  discoveryPages["closingcoach:first"] = { status: 400, body: { error: { message: "Application request limit reached", code: 4 } } };
  let rateThrew = false;
  try {
    await ctx.handlers.sync_instagram_source!({ payload: { sourceId: coachId } } as never);
  } catch {
    rateThrew = true;
  }
  check("a rate limit throws so the queue retries later", rateThrew);

  discoveryPages["closingcoach:first"] = { status: 400, body: { error: { message: "Error validating access token", code: 190 } } };
  await ctx.handlers.sync_instagram_source!({ payload: { sourceId: coachId } } as never);
  const afterExpiry = (await repos.sales.integrations.list("instagram"))[0];
  check("an expired token marks the connection for reconnecting", afterExpiry.status === "error" && (afterExpiry.lastError ?? "").includes("Reconnect"));
  check("explanations are plain language", explainMetaError(new MetaGraphError("x", 400, 10, null)).includes("App Review"));

  section("Disconnecting");
  await disconnectInstagram(repos.sales);
  const gone = (await repos.sales.integrations.list("instagram"))[0];
  check("tokens are deleted on disconnect", gone.status === "disconnected" && gone.encryptedAccessToken === null);
  ctx = await createSalesContext({ repos, env, gateway, fileStore: null, http: transport });
  check("and nothing syncs afterwards", !ctx.instagramConnected && (await ctx.training.syncAllInstagram()) === 0);

  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
