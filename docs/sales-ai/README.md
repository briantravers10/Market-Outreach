# Trellis Sales AI — what was built, and how to switch it on

Branch: `claude/trellis-ai-sales-system-e49wg8`. Nothing is deployed to production.
The plan this follows is in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).

Two agents were added to Market Outreach. Everything already in the app (prospecting,
Manager, Communications Centre, spend, auth) is unchanged, and its test suites still pass.

- **Sales Training Agent** learns sales techniques from Instagram accounts and posts,
  uploaded videos, screenshots, documents, transcripts and your notes. Everything it
  extracts waits for your review before the other agent can use it.
- **AI Sales Response Agent** reads replies from leads (Gmail, Outlook, texts), works out
  what they want, and drafts an answer. It uses only techniques you approved and Trellis
  facts you entered. **Nothing is sent until you approve the exact words.**

---

## 1. What you can do, page by page

All pages are under **Sales AI** in the sidebar. They work on desktop, iPad and phone
(checked at 390 px wide with no sideways scrolling).

| Page | What it does |
|---|---|
| **Teach Your AI** `/sales/training` | One ChatGPT-style box with an attach button. Paste anything: Instagram Reels or accounts, YouTube or TikTok links, articles, email threads, scripts, or your own thoughts; attach videos, screenshots or documents. The system works out what each part is. Short words next to a link (e.g. "use this when they say it's too expensive") are treated as instructions for that material. Each submission shows progress (found, learned, skipped, needs you, failed, lessons), explains anything it could not read with what to do instead, takes pasted text for those items, and retries failures. |
| **Review** `/sales/training/review` | Every proposed lesson: what was learned, why it works, an example customer message and your AI's answer, when it is and isn't used, and the source with a quote. **Approve**, **Reject**, **Request changes** (in plain words, e.g. "make this less pushy"; the AI rewrites it and shows the new version, still unapproved), and **Approve all**. Approve all skips lessons flagged as a duplicate of, or in conflict with, approved knowledge. |
| **Knowledge Library** `/sales/training/library` | Active, disabled and rejected lessons with search, topic filter, disable/enable, and "Worth a look" for conflicts, duplicates and near-identical lessons. Each lesson's page (`/sales/knowledge/<id>`) has full editing and every previous version. Also: write a lesson yourself, training history, and links to sources and settings. The old `/sales/knowledge` address redirects here. |
| **Sources & settings** `/sales/training/sources` | The previous Sales Training page, unchanged: every source and item, sync, enable/disable, the AI monthly budget and hourly limit, background work and activity. |
| **Instagram** `/sales/instagram` | Connect your Instagram professional account (Facebook Login), see what Instagram allows, disconnect. |
| **AI Sales Agent** `/sales/agent` | Practise: paste a customer message and see the draft, with revise and regenerate. Set the sign-off name. Manage the do-not-contact list. |
| **Inbox & Drafts** `/sales/inbox` | Connect Gmail and Outlook. Every draft is shown with the customer's message, the earlier conversation, objections, buying signals, the techniques used and where they came from, the facts used, why it was written that way, and the next step. Buttons: **Approve & send**, **Edit & send**, **Save draft**, **Revise** (in plain words), **Regenerate**, **Reject**, 👍 / 👎. On sent replies: mark *Meeting booked*, *Demo booked*, *Became a customer* or *Not interested*. |
| **Performance & Analytics** `/sales/analytics` | Drafts, sends, approval, edit, reply and positive-reply rates, meetings, demos, new customers, opt-outs and AI spend, split by channel, industry and technique. Shows suggested playbook changes to accept or dismiss. |
| **Trellis Product Knowledge** `/sales/product` | Features, pricing, industries, integrations, FAQ, advantages, limitations, approved offers and approved claims. Every edit keeps the earlier wording. **It starts empty**; until you fill it, drafts say nothing specific about Trellis. |

### Safety rules the code enforces (each one is tested)

- **No send without approval.** Approval is recorded for the exact recipient, subject and
  body. Editing afterwards cancels the approval. If the draft changed in another tab, the
  send is refused.
- **Opt-outs.**
  - STOP, unsubscribe and "don't contact me" are caught by rules before any AI runs, and by
    the model as a backup.
  - An opt-out covers every email address and phone number held for that contact, and
    cancels anything already waiting to go to them.
  - The do-not-contact list is checked again at the moment of sending.
- **No invented facts.**
  - Prices, percentages, discounts, free trials, guarantees and meeting times that are not
    in your product facts or the conversation are flagged.
  - The agent gets one automatic retry; if the problem is still there, the draft carries a
    warning that you must tick before it can be sent.
- **Right sender, right thread.**
  - A reply goes out from the mailbox the customer wrote to, in the same thread: Gmail
    `threadId` plus In-Reply-To and References headers, or Outlook's reply endpoint.
  - If that mailbox is disconnected, sending is refused; it never switches to another
    sender.
- **Untrusted content stays data.**
  - Captions, transcripts, documents and customer messages are wrapped and marked as
    untrusted, so text inside them that looks like an instruction is treated as data.
  - The model only returns JSON; nothing it writes can send a message, approve a
    technique or change product facts.
- **The playbook changes only when you say so.**
  - Suggested changes are stored as proposals.
  - Approved techniques and product facts are never rewritten automatically.
  - A suggestion that cites no real evidence is discarded.
- **AI spend.**
  - A monthly cap (default **$0, meaning no paid AI calls**) and an hourly call limit.
  - Every call is costed in the AI usage ledger.
  - Work that hits the cap or has no model waits in the queue and is not lost.

---

## 2. What you need to connect

Nothing below is required to *open* the pages: each page says what is missing. Add these
in **Vercel → market-outreach → Settings → Environment Variables** (all server-side; none
is exposed to the browser), then redeploy.

### Required for the agents to do anything

| Variable | What it is | Where to get it |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude, which writes analyses, extractions and drafts | console.anthropic.com → API keys |
| `SALES_TOKEN_ENCRYPTION_KEY` | Encrypts Instagram, Gmail and Outlook tokens at rest (AES-256-GCM) | `openssl rand -hex 32` (64 hex characters). Keep it: changing it means reconnecting the accounts. |
| `CRON_SECRET` | Lets Vercel Cron run the background worker | Any long random string. It is probably already set for the existing crons. |
| `SESSION_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Login. Also signs the OAuth "state" | See `NEEDS_OWNER_INPUT.md` §1 |

Then, on **Sales Training → What is connected**, set a **monthly AI budget**. Until you do,
no paid call runs.

### Optional, by feature

**Meaning-based search, and transcription of videos and audio**

| Variable | Notes |
|---|---|
| `OPENAI_API_KEY` | Used for embeddings (`text-embedding-3-small`) and Whisper transcription. Without it, search matches on wording only and video needs a pasted transcript. |

**YouTube channels in the Teach box**

| Variable | Notes |
|---|---|
| `YOUTUBE_API_KEY` | A YouTube Data API v3 key (Google Cloud, free daily quota). Lets the Teach box list a channel's recent uploads and read full video descriptions. Server-side only. Without it, pasting a channel explains this and asks for individual video links. |
| `SALES_EMBEDDINGS=off` | Turns embeddings off even when the key is set. |

**Choosing the model**

| Variable | Notes |
|---|---|
| `SALES_AI_PROVIDER` | `anthropic` (default) or `openai` |
| `SALES_AI_MODEL` | Override the default model |

**Large uploads (over 4 MB) in production**

| Variable | Notes |
|---|---|
| `SUPABASE_URL` | Your Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role key |
| `SALES_STORAGE_BUCKET` | Defaults to `sales-training`. Create the bucket as **private**. |

**Instagram**

| Variable | Notes |
|---|---|
| `META_APP_ID` | From your Meta app |
| `META_APP_SECRET` | From your Meta app |
| `META_GRAPH_VERSION` | Defaults to `v23.0` |

**Gmail**

| Variable | Notes |
|---|---|
| `GOOGLE_CLIENT_ID` | From Google Cloud (steps in §3) |
| `GOOGLE_CLIENT_SECRET` | From Google Cloud |

**Outlook**

| Variable | Notes |
|---|---|
| `MICROSOFT_CLIENT_ID` | From Microsoft Entra |
| `MICROSOFT_CLIENT_SECRET` | From Microsoft Entra |
| `MICROSOFT_TENANT` | Defaults to `common` |

**Texts**

| Variable | Notes |
|---|---|
| `TWILIO_ACCOUNT_SID` | Already used by the Communications Centre |
| `TWILIO_AUTH_TOKEN` | Also used to verify incoming-text webhooks |
| `TWILIO_FROM_NUMBER` | Already used by the Communications Centre |

**Email sent outside a connected mailbox**

| Variable | Notes |
|---|---|
| `RESEND_API_KEY` | Already used by the Communications Centre |
| `RESEND_FROM_EMAIL` | Already used by the Communications Centre |

**Custom domain**

| Variable | Notes |
|---|---|
| `SALES_APP_URL` | For example `https://app.example.com`. The OAuth redirect addresses and the Twilio signature check use it. Set it whenever the app is not served at its Vercel URL. |

---

## 3. Connecting each service

Replace `https://YOUR-APP` with your deployment's address (or `SALES_APP_URL`).

### Claude

Create a key at console.anthropic.com → set `ANTHROPIC_API_KEY` → set a monthly budget on
the Sales Training page.

### Instagram (Meta)

1. In developers.facebook.com, create an app of type **Business**.
2. Add the **Facebook Login for Business** product.
3. Add this valid OAuth redirect URI: `https://YOUR-APP/api/integrations/instagram/callback`.
4. Your Instagram account must be **Business or Creator**, linked to a Facebook Page you
   manage.
5. Set `META_APP_ID` and `META_APP_SECRET`, then use **Connect** on the Instagram page.
   - Permissions requested: `instagram_basic`, `pages_show_list`,
     `pages_read_engagement`, `business_management`.
   - In development mode this works for people with a role on the app.
   - To use it beyond that, Meta's App Review and business verification are needed.
6. What Instagram allows:
   - Captions and metadata from other **Business or Creator** accounts, through Business
     Discovery.
   - **Not** personal accounts.
   - **Not** reliably the video files of other people's Reels.
   - When the video isn't available, the item is marked *caption only*. You can then
     upload the video or paste a transcript.
   - Video is downloaded only from sources where you ticked that you have the right to
     download it.

### Gmail

1. Go to console.cloud.google.com, create a project, and enable the **Gmail API**.
2. Set up the OAuth consent screen:
   - If the mailbox is on Google Workspace, choose **Internal** user type.
   - For a personal @gmail.com address, choose **External** and add yourself as a test
     user.
3. Create an OAuth client ID of type **Web application** with this redirect URI:
   `https://YOUR-APP/api/integrations/mail/gmail/callback`.
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, then press **Connect Gmail** on
   Inbox & Drafts.
5. Scopes requested: `gmail.readonly` and `gmail.send`.

**Important:** Google classes these as *restricted* scopes.
- An **External** app left in *Testing* status issues refresh tokens that expire after 7
  days, so the mailbox will need reconnecting weekly. The Inbox shows it as needing
  attention.
- To avoid that, either use a Workspace account with an **Internal** app, or publish the
  app and pass Google's verification.
- Publishing an app with restricted scopes requires a third-party security assessment.

### Outlook / Microsoft 365

1. Go to entra.microsoft.com → App registrations → New registration.
2. Under **Web** platform, add this redirect URI:
   `https://YOUR-APP/api/integrations/mail/outlook/callback`.
3. Under Certificates & secrets, create a client secret.
4. Under API permissions, add these **delegated** permissions:
   `offline_access`, `User.Read`, `Mail.Read`, `Mail.Send`.
5. Set `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` and, for a single organisation,
   `MICROSOFT_TENANT` (your tenant ID).
6. Press **Connect Outlook**.

### Twilio (texts)

With the three `TWILIO_*` variables set, go to the Twilio console → Phone Numbers → your
number → Messaging → **A message comes in**. Set it to webhook, **HTTP POST**, with this
URL: `https://YOUR-APP/api/webhooks/twilio`.

- The route refuses any request without a valid Twilio signature.
- It ignores texts sent to any other number.
- It never replies by itself.

To text US numbers from a 10-digit long code, Twilio requires **A2P 10DLC registration**
(brand plus campaign).

### Mailbox polling and the worker

`apps/dashboard/vercel.json` adds two schedules:
- `/api/cron/sales-worker` every 5 minutes: background jobs and mailbox checks.
- `/api/cron/sales-daily` once a day: Instagram checks, plus suggestions on Mondays.

**Vercel's Hobby plan runs cron jobs at most once a day**, so a 5-minute worker needs the
Pro plan. On Hobby, use **Check for replies now** (Inbox) and **Run background work now**
(Training), or call the worker route from an external scheduler with
`Authorization: Bearer $CRON_SECRET`.

---

## 4. Database migrations

| File | What it does |
|---|---|
| `supabase/migrations/20261203110000_catch_up_existing_tables.sql` | Creates tables the app already used in SQLite but that had no Supabase migration. Idempotent (`IF NOT EXISTS`). |
| `supabase/migrations/20261203120000_trellis_sales_ai.sql` | Adds the Sales AI tables (listed below). Row-level security is on and `anon` and `authenticated` access is revoked, so only the server, with the service role, can read them. |
| `supabase/migrations/20261209120000_sales_teach_redesign.sql` | Teach redesign. **Additive only**: `ADD COLUMN IF NOT EXISTS` on sources, items and techniques (submission link, comparison with approved lessons, revision number), and two new tables, `sales_teach_submissions` and `sales_technique_revisions`, with the same RLS lockdown. Nothing is dropped, renamed or rewritten; existing techniques keep their status. |

The Sales AI tables are: `sales_training_sources`, `sales_training_items`,
`sales_techniques`, `product_knowledge`, `product_knowledge_history`, `sales_jobs`,
`sales_drafts`, `sales_message_meta`, `sales_outcomes`, `contact_opt_outs`,
`sales_proposals`, `integration_accounts`, `ai_usage` and `sales_activity`.

Locally (SQLite) the same tables are created automatically from `packages/db/src/schema.sql`.

**The migrations have not been applied to Supabase.** The project `qfxomqoflbltwsimhdmu` is
paused, and I did not restore it without your say-so. To apply them:
1. Restore the project in the Supabase dashboard.
2. Run the files in order, with `supabase db push` or the SQL editor.

---

## 5. Monthly cost — rough estimates

These are estimates, not quotes. The AI figures come from the price table in
`packages/core/src/sales/ai/gateway.ts`; check each provider's pricing page, because
prices change. The dashboard records the actual estimated cost of every call.

| Item | Assumption | Approx. per month |
|---|---|---|
| Claude (default model) drafting | about $0.07 per draft (analysis plus reply, ~11k input / ~1.3k output tokens). 300 drafts. | ~$20 |
| Claude training extraction | about $0.05 per post or document. 200 items. | ~$10 |
| Playbook suggestions | 4 runs | under $1 |
| OpenAI embeddings | thousands of techniques | under $0.10 |
| Whisper transcription | $0.006 per minute. 100 one-minute videos. | ~$0.60 |
| Twilio | number ~$1–2; each SMS segment ~1¢ plus carrier fees; A2P 10DLC brand and campaign fees | ~$5–15 at low volume |
| Resend | free tier covers 3,000 emails a month | $0 |
| Gmail / Microsoft Graph APIs | | $0 |
| Vercel Pro (needed for the 5-minute worker) | | $20 |
| Supabase (if the free tier is outgrown) | Pro | $25 |

The AI budget cap you set limits the AI lines. For example, a $30 cap stops paid calls at
$30, and the remaining work waits for the next month or a higher cap.

---

## 6. Test results

Run from the repository root. Every suite runs against a real SQLite database; external
services are replaced by scripted stand-ins.

| Suite | Checks | Covers |
|---|---|---|
| `npm run test-sales-training` | 83 passed | imports, parsing, dedupe, queue, retries, budget deferral, leases, knowledge-base editing and search |
| `npm run test-sales-instagram` | 53 passed | encryption, OAuth state, Graph requests, Business Discovery sync, personal accounts, rate limits, token expiry |
| `npm run test-sales-agent` | 81 passed | opt-outs, grounding, product-knowledge versions, drafting, revise and regenerate, practice |
| `npm run test-sales-comms` | 82 passed | Gmail and Outlook OAuth, refresh and revocation, inbox filtering, threaded sending, the approval gate, Twilio signatures |
| `npm run test-sales-feedback` | 37 passed | outcomes, technique credit, analytics, proposals |
| `npm run test-sales-teach` | 88 passed | the Teach box (links, files, notes, mixed), link reading (robots.txt, private addresses, JS-only pages, YouTube/TikTok limits, retries), progress counts, duplicate prevention, comparison with approved lessons, approve / reject / approve all / request changes with history, retrieval, owner preferences in drafts, learning from edits, YouTube channels, pre-redesign records |
| Existing: `test-comms` 78, `test-manager` 173, `test-auth` 72, `test-spend` 60 | all passed | unchanged behaviour |

Also passing: `npm run typecheck` and `next build`.

Browser checks with Playwright covered:
- every Sales AI page at desktop width and at 390 px,
- the approval refusals,
- forged OAuth callbacks,
- anonymous access being redirected to login,
- the unsigned Twilio webhook being refused.

**Not tested against the real services:**
- No real Anthropic, OpenAI, Meta, Google, Microsoft or Twilio account was available
  here, so those paths are tested only against scripted responses based on each
  provider's documented formats.
- The Twilio signature check follows Twilio's documented algorithm, and the test pins the
  documentation's worked example; check that value against Twilio's current page.
- Run one real message end to end through each service before relying on it.

---

## 7. Known limitations

- **YouTube** does not let apps read what is said in a video. A pasted video is learned from its public description only when that is substantial (the lesson says so); otherwise you are asked to paste the transcript or attach the video. Listing a whole channel needs `YOUTUBE_API_KEY`.
- **TikTok** shares only a video's caption with apps, and cannot list an account's videos.
- **Web pages** are read without a browser: pages built by JavaScript, behind a login, or that ask crawlers not to read them (robots.txt) are not read; you are asked for the text or a PDF instead.
- **Instagram** gives no transcripts for other people's Reels. Personal accounts can't be
  read. Use outside development mode needs Meta App Review.
- **Gmail in Testing mode** must be reconnected weekly (see §3).
- **Mailbox reading is by polling** every 5 minutes, not push.
  - Only conversations with leads, people you have written to, or threads you are in are
    read in.
  - A brand-new prospect who writes in cold is not imported unless they are a lead.
- **Matching a reply to a lead** uses email or phone. If several leads share an address,
  none is assumed and the draft says so.
- **Outlook replies** are sent through the reply endpoint, which does not return the new
  message's id; the thread is still kept.
- **Meetings, demos and sales** are counted only when you mark them; the app does not read
  your calendar or billing.
- **Analytics** show associations, not causes. Small numbers are labelled "too few". A
  reply usually uses several techniques, so they share the credit.
- **Vector search** runs in the app over JSON-stored embeddings. That is fine for
  thousands of techniques; move to pgvector if the knowledge base grows past ~20k.
- **Uploads**: large uploads in production need Supabase Storage. Without it, the limit is
  4 MB per file.
- **Email-only fallback**: replies to texts and to email that did not come through a
  connected mailbox use Resend or Twilio. Those are separate senders from your mailbox.

---

## 8. Deploying

1. Review the branch and merge it when you're happy. Nothing has been deployed.
2. Restore the Supabase project and apply the two migrations (§4).
3. Set the environment variables (§2) in Vercel. Use **Preview** first if you want to try
   it on a preview deployment.
4. Deploy. Log in, open **Sales Training → What is connected**, and set the AI budget.
5. Add your product facts on **Trellis Product Knowledge** before relying on drafts.
6. Connect Instagram, Gmail or Outlook, and Twilio as needed (§3). Add a few training
   sources and approve the techniques you want used.
7. Send yourself a test: email the connected mailbox from an address that is a lead, or
   text the Twilio number. Then check Inbox & Drafts, approve, and confirm it arrives in
   the same thread.
