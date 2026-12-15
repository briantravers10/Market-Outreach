# Trellis Sales AI — Implementation Plan

Branch: `claude/trellis-ai-sales-system-e49wg8`

This extends the existing Market Outreach platform. Nothing existing is rebuilt.
Every addition sits beside the prospecting pipeline and reuses its storage,
auth, spend, comms and cron machinery.

## 1. What already exists and is reused

| Existing piece | Where | How the Sales AI reuses it |
|---|---|---|
| Next.js 15 dashboard, server components + server actions, `globals.css` design system | `apps/dashboard` | Six new pages under `/sales/*`, same panels/KPI tiles/badges, same mobile header menu |
| Auth (signed-cookie sessions, middleware protects everything by default) | `middleware.ts`, `lib/authConfig.ts` | New pages are protected automatically. Webhooks get the same self-authenticating bypass as `/api/cron/*`, and verify their own signatures |
| One SQL layer for SQLite (dev) and Postgres/Supabase (deployed) | `packages/db/src/sqlClient.ts` | New repositories are written once against `SqlClient`; new tables go in `schema.sql` **and** a Supabase migration |
| Communications Centre: draft → approve (content fingerprint) → send, Resend + Twilio providers | `packages/core/src/comms/*` | Inbound and outbound sales messages are `communications` rows; approval still goes through `CommsService.approve`, and every send re-checks the fingerprint |
| Contact matching, leads table (77k real businesses) | `leadsRepo`, `contactResolver` | Incoming replies are matched to leads by email/phone; lead industry, website/booking findings feed the response agent |
| Anthropic Messages API use, "never invent numbers" guard | `manager/brain.ts` (`numbersAreGrounded`) | Same principle generalised: drafts whose prices/percentages are not in approved Trellis product facts are flagged |
| Spend ledger and operator-set caps in `app_settings` | `spend/*`, `settingsRepo` | AI usage gets its own ledger and a monthly cap; cap of zero (the default) means no paid AI calls happen |
| Vercel Cron with `CRON_SECRET` | `app/api/cron/*`, `vercel.json` | New worker cron drains the sales job queue; a daily cron schedules Instagram checks |

## 2. Architecture

```
                         ┌─────────────────────────── Dashboard (/sales/*) ───────────────────────────┐
                         │ Training · Knowledge Base · AI Sales Agent · Inbox & Drafts · Analytics ·  │
                         │ Trellis Product Knowledge                                                  │
                         └──────────────┬───────────────────────────────────────────┬─────────────────┘
                                        │ server actions                            │
 Agent 1: Sales Training Agent          ▼                                           ▼   Agent 2: Sales Response Agent
 ┌──────────────────────────────┐   ┌───────────────┐        ┌─────────────────────────────────────────┐
 │ importers (manual, IG URL,   │──▶│  sales_jobs   │──────▶ │ worker (cron every 5 min + "run now")   │
 │ uploads, Business Discovery) │   │ (queue, retry │        │  process_item → transcribe → extract    │
 └──────────────────────────────┘   │  + backoff,   │        │  embed_technique                        │
                                    │  dedupe keys) │        │  sync_instagram_source                  │
 inbound email/SMS (Gmail,          └───────────────┘        │  poll_mailbox → generate_draft          │
 Outlook polling, Twilio webhook) ────────▲                  └─────────────────────────────────────────┘
                                          │
          knowledge retrieval (embeddings + lexical) ◀── response generation ──▶ draft for approval
```

Modules (all in `packages/core/src/sales/`):

| Responsibility | Module |
|---|---|
| Content importing | `training/trainingService.ts`, `training/instagramUrls.ts`, `training/fileStore.ts`, `training/documentText.ts` |
| Video transcription and extraction | `training/pipeline.ts`, `training/extraction.ts`, `ai/providers.ts` |
| Instagram (Facebook Login, Business Discovery) | `integrations/metaGraph.ts`, `integrations/instagram.ts` |
| Knowledge retrieval | `knowledge/knowledgeBase.ts`, `knowledge/retrieval.ts` |
| Trellis product knowledge | `product/productKnowledge.ts` |
| Customer response generation | `agent/responseAgent.ts`, `agent/safety.ts`, `agent/drafts.ts` |
| Approval and sending | `agent/approval.ts` (on top of the existing `comms/commsService.ts`) |
| Communications integration | `integrations/mailbox.ts`, `integrations/mailboxSync.ts`, `integrations/twilioInbound.ts`, `integrations/secretBox.ts` |
| Feedback, outcomes, proposals, analytics | `learning/learning.ts`, `learning/analytics.ts` |
| AI provider, budget and rate limit, queue, wiring | `ai/llm.ts`, `ai/gateway.ts`, `queue/salesQueue.ts`, `context.ts` |

The setup guide, costs, test results and limitations are in [README.md](README.md).

### Decisions worth knowing

- **Vectors are stored as JSON on both backends and scored in-process.** The knowledge base is hundreds to low thousands of techniques; cosine over that is milliseconds, and it keeps SQLite (dev/tests) and Postgres running the same SQL. Retrieval is hybrid: cosine similarity when an embeddings key exists, lexical scoring always, and only **approved** techniques are ever retrieved. Only the top matches are sent to the model, never the whole database. Moving to pgvector is a contained change in `knowledge/retrieval.ts` if the base grows past ~20k entries.
- **Claude by default, OpenAI optional.** `SALES_AI_PROVIDER=anthropic|openai`. Claude calls use the official SDK with structured JSON output. Anthropic has no embeddings endpoint, so embeddings use OpenAI (`text-embedding-3-small`) when `OPENAI_API_KEY` is set; without it retrieval is lexical-only and says so.
- **Untrusted content stays data.** Captions, transcripts, documents and customer messages are wrapped in labelled blocks the model is told never to follow. The model only returns JSON; no model output can send a message, change a technique's status, or edit product facts.
- **Nothing sends without approval.** `SALES_AUTO_SEND` does not exist. Every outbound message is a draft until the owner presses Approve and send.
- **No fabricated data.** Pages show empty states until real data exists. Trellis product knowledge ships empty; the agent refuses to quote prices or features that are not in it.

## 3. Instagram — what is actually possible (verified, not assumed)

| Need | Official route | Reality |
|---|---|---|
| Your own professional account's posts, captions, video files | Instagram API (Facebook Login or Instagram Login) `/{ig-user-id}/media` | Works once connected. `media_url` for your own videos is downloadable, so transcription works. |
| Another account's posts | Business Discovery (`/{your-ig-user-id}?fields=business_discovery.username(x){media{...}}`) via Facebook Login | Works **only** if the other account is Business or Creator (not personal), **only** through your own professional account linked to a Facebook Page, needs `instagram_basic` + `pages_read_engagement` (and App Review / Advanced Access outside development mode). Returns caption, timestamp, permalink, media type, like/comment counts. `media_url` for video is **not reliably returned** (omitted for copyrighted audio, and for Reels with downloads disabled). |
| Audio / transcript of someone else's Reel | none | No official API exposes audio or transcripts. Downloading via an unofficial scraper breaks Meta's terms, so it is not built. |
| A single post URL | oEmbed (Meta oEmbed Read, App Review + business verification) | Embed HTML only; thumbnails/author removed Nov 2025. Used only to confirm the URL; captions come from Business Discovery or manual paste. |

So: the daily sync imports **captions and metadata** from enabled Business/Creator accounts. Video transcription for third-party content happens when Meta returns a `media_url` **and** you have ticked "I have the right to download this account's media" on that source; otherwise the item is marked *caption only* and the dashboard offers the manual route: upload the video (or a screen recording you made), paste the transcript, or paste the caption.

## 4. Phases

| Phase | Scope | Exit test |
|---|---|---|
| 1 | Schema + migrations; Sales Training dashboard; manual import (notes, text, transcripts, documents, images, videos, IG URLs); knowledge base with approve/edit/reject/disable/delete; semantic + lexical search; job queue; activity log; AI budget + rate limit | `npm run test-sales-training` |
| 2 | Instagram connection (OAuth), Business Discovery sync, daily schedule, transcription, extraction pipeline, duplicate prevention | `npm run test-sales-instagram` (HTTP stubbed) |
| 3 | Trellis product knowledge; Sales Response Agent; objection/opt-out/buying-signal detection; RAG; grounding guard; drafts | `npm run test-sales-agent` |
| 4 | Gmail + Outlook OAuth (polling, threaded replies from the right mailbox), Twilio inbound webhook, lead matching, Inbox & Drafts approval UI, natural-language revisions | `npm run test-sales-comms` |
| 5 | Feedback capture, outcome tracking, technique performance, proposals for review, analytics dashboard | `npm run test-sales-feedback` |
| 6 | Security review, full regression of existing suites, typecheck, production build | all suites + `next build` |

Deployment stays on this branch until you review it. Production is not touched.
