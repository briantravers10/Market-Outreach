import Link from "next/link";
import { OUTCOME_LABELS, OWNER_OUTCOMES, listMailboxes, mailboxConfigFromEnv, shownDraftHash, type SalesDraft } from "@market-outreach/core";
import { KpiTile } from "../../../../components/KpiTile";
import { DraftView } from "../../../../components/sales/DraftView";
import { Notice } from "../../../../components/sales/Notice";
import { StatusBadge } from "../../../../components/sales/StatusBadge";
import { isDemoMode } from "../../../../lib/demo";
import {
  approveSendAction,
  checkMailNowAction,
  disconnectMailboxAction,
  draftFeedbackAction,
  recordOutcomeAction,
  rejectDraftAction,
  reviseDraftAction,
  saveDraftAction,
} from "../../../../lib/salesActions";
import { getSalesContext, relativeTime } from "../../../../lib/salesData";

export const dynamic = "force-dynamic";
// Sending, checking mail and regenerating all happen inside server actions.
export const maxDuration = 120;

const WAITING: SalesDraft["status"][] = ["pending", "approved", "send_failed"];

/**
 * Inbox & Drafts: every reply the agent wrote, waiting for the owner. Nothing
 * here is sent until the owner presses a send button on that exact wording.
 */
export default async function InboxPage({ searchParams }: { searchParams: Promise<{ notice?: string; tone?: string; draft?: string }> }) {
  const params = await searchParams;
  const ctx = await getSalesContext();
  const sales = ctx.repos.sales;
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const [waitingAll, decided, mailboxes, sentWeek, ai] = await Promise.all([
    sales.drafts.list({ status: WAITING, limit: 100, campaign: "exclude" }),
    sales.drafts.list({ status: ["sent", "rejected"], limit: 15, campaign: "exclude" }),
    listMailboxes(ctx.repos),
    sales.drafts.count({ status: "sent", since: weekAgo }),
    ctx.gateway.status(),
  ]);
  const waiting = waitingAll.filter((d) => !d.context.practice);
  const selected = (params.draft ? await sales.drafts.get(params.draft) : null) ?? waiting[0] ?? null;
  const history = selected && !selected.context.practice ? await ctx.drafts.history(selected.channel, selected.recipient, selected.communicationId) : [];
  const sendingMailbox = selected?.mailboxAccountId ? mailboxes.find((m) => m.id === selected.mailboxAccountId) ?? null : null;
  const readiness = ctx.comms.readiness();
  const gmailMissing = mailboxConfigFromEnv("gmail", ctx.env).missing;
  const outlookMissing = mailboxConfigFromEnv("outlook", ctx.env).missing;
  const recorded = selected?.status === "sent" ? (await sales.outcomes.list({ limit: 1000 })).filter((o) => o.draftId === selected.id) : [];
  const open = selected ? WAITING.includes(selected.status) && !selected.context.practice : false;
  const disabled = isDemoMode;

  const sendsVia = (d: SalesDraft) =>
    d.channel === "sms"
      ? readiness.sms.ready
        ? `Twilio (${process.env.TWILIO_FROM_NUMBER ?? "your number"})`
        : `not possible yet — ${readiness.sms.explanation}`
      : d.mailboxAccountId
        ? sendingMailbox
          ? `${sendingMailbox.accountEmail}${sendingMailbox.status === "connected" ? ", in the same thread" : ` — ${sendingMailbox.status}: reconnect it below`}`
          : "the mailbox it arrived in (no longer connected)"
        : readiness.email.ready
          ? "Resend (no mailbox thread for this one)"
          : `not possible yet — ${readiness.email.explanation}`;

  return (
    <div>
      <div className="page-header">
        <h1>Inbox &amp; Drafts</h1>
        <p>
          Replies from leads, and the answers the <Link href="/sales/agent">AI Sales Agent</Link> drafted for them. Nothing is
          sent until you approve the exact words.
        </p>
      </div>

      <Notice notice={params.notice} tone={params.tone} />

      <div className="kpi-grid">
        <KpiTile label="Waiting for you" value={String(waiting.length)} />
        <KpiTile label="Sent in the last 7 days" value={String(sentWeek)} />
        <KpiTile label="Mailboxes connected" value={String(mailboxes.filter((m) => m.status === "connected").length)} />
        <KpiTile label="Texts" value={readiness.sms.ready ? "Ready" : "Not set up"} />
      </div>

      {!ctx.agent && (
        <div className="auth-notice" style={{ marginBottom: 16 }}>
          {ai.llmDescription} Replies are still read in; drafts are written once a model is connected.
        </div>
      )}

      <div className="grid-2">
        <div className="panel">
          <h2>Waiting for you <small>{waiting.length}</small></h2>
          {waiting.length === 0 ? (
            <p className="muted" style={{ fontSize: 13 }}>
              Nothing waiting. When a lead replies to a connected mailbox or texts your Twilio number, a draft appears here.
            </p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
              {waiting.map((d) => (
                <li key={d.id} style={{ padding: "8px 0", borderBottom: "1px solid var(--hairline)", fontSize: 13 }}>
                  <Link href={`/sales/inbox?draft=${d.id}`} style={{ fontWeight: selected?.id === d.id ? 600 : 400 }}>
                    {d.recipientName ?? d.businessName ?? d.recipient}
                  </Link>{" "}
                  <StatusBadge status={d.status} /> {d.warnings.length > 0 && <span className="badge badge-retry">check</span>}
                  <div className="muted" style={{ fontSize: 12 }}>
                    {d.channel === "sms" ? "Text" : "Email"} · {(d.intent ?? "").replace(/_/g, " ")} · {relativeTime(d.createdAt)}
                  </div>
                  <div className="muted" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    “{(d.context.inboundBody ?? "").slice(0, 120)}”
                  </div>
                </li>
              ))}
            </ul>
          )}
          <form action={checkMailNowAction} style={{ marginTop: 12 }}>
            <button className="btn btn-secondary btn-small" type="submit" disabled={disabled}>Check for replies now</button>
          </form>
          <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Connected mailboxes are also checked every 5 minutes.</p>
        </div>

        <div className="panel">
          <h2>Where replies come from</h2>
          {mailboxes.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table>
                <thead>
                  <tr>
                    <th>Mailbox</th>
                    <th>Status</th>
                    <th>Last checked</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {mailboxes.map((m) => (
                    <tr key={m.id}>
                      <td>
                        {m.accountEmail} <span className="muted">({m.provider === "gmail" ? "Gmail" : "Outlook"})</span>
                        {m.lastError && <div className="muted" style={{ fontSize: 12, color: "var(--danger, #b42318)" }}>{m.lastError}</div>}
                      </td>
                      <td><StatusBadge status={m.status} /></td>
                      <td className="muted">{m.lastSyncAt ? relativeTime(m.lastSyncAt) : "never"}</td>
                      <td>
                        {m.status !== "disconnected" ? (
                          <form action={disconnectMailboxAction}>
                            <input type="hidden" name="id" value={m.id} />
                            <button className="btn btn-ghost btn-small" type="submit" disabled={disabled}>Disconnect</button>
                          </form>
                        ) : (
                          <a className="btn btn-ghost btn-small" href={`/api/integrations/mail/${m.provider}/start`}>Reconnect</a>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="btn-row" style={{ margin: "10px 0" }}>
            {gmailMissing.length === 0 ? (
              <a className="btn btn-secondary btn-small" href="/api/integrations/mail/gmail/start">Connect Gmail</a>
            ) : (
              <span className="muted" style={{ fontSize: 12.5 }}>Gmail: set {gmailMissing.join(", ")}.</span>
            )}
            {outlookMissing.length === 0 ? (
              <a className="btn btn-secondary btn-small" href="/api/integrations/mail/outlook/start">Connect Outlook</a>
            ) : (
              <span className="muted" style={{ fontSize: 12.5 }}>Outlook: set {outlookMissing.join(", ")}.</span>
            )}
          </div>
          {outlookMissing.length > 0 && (
            <details className="setup-steps" style={{ margin: "6px 0 10px", fontSize: 13 }}>
              <summary style={{ cursor: "pointer", fontWeight: 600 }}>How to set up Outlook (about 10 minutes)</summary>
              <ol style={{ paddingLeft: 18, margin: "8px 0 0", display: "grid", gap: 6 }}>
                <li>
                  Go to <span className="mono">entra.microsoft.com</span> → App registrations → New registration. Name it
                  &ldquo;Market Outreach&rdquo;, choose &ldquo;Accounts in this organizational directory only&rdquo;.
                </li>
                <li>
                  Under Redirect URI choose &ldquo;Web&rdquo; and paste{" "}
                  <span className="mono">{`${process.env.SALES_APP_URL?.replace(/\/$/, "") ?? "https://your-site"}/api/integrations/mail/outlook/callback`}</span>.
                </li>
                <li>
                  API permissions → Add → Microsoft Graph → Delegated: <span className="mono">offline_access</span>, <span className="mono">openid</span>,{" "}
                  <span className="mono">email</span>, <span className="mono">User.Read</span>, <span className="mono">Mail.Read</span>,{" "}
                  <span className="mono">Mail.Send</span>. Then &ldquo;Grant admin consent&rdquo;.
                </li>
                <li>Certificates &amp; secrets → New client secret. Copy its <em>Value</em> straight into Vercel; never paste it anywhere else.</li>
                <li>
                  In Vercel (Settings → Environment Variables, Production) set <span className="mono">MICROSOFT_CLIENT_ID</span> (Application ID),{" "}
                  <span className="mono">MICROSOFT_TENANT</span> (Directory ID) and <span className="mono">MICROSOFT_CLIENT_SECRET</span>, then redeploy.
                </li>
                <li>Come back here and press Connect Outlook.</li>
              </ol>
            </details>
          )}
          {!ctx.box && <p className="muted" style={{ fontSize: 12.5 }}>SALES_TOKEN_ENCRYPTION_KEY must be set before any mailbox can be connected.</p>}
          <p className="muted" style={{ fontSize: 12.5 }}>
            Only conversations with leads, people you have written to, or threads you are in are read in. Everything else in the
            mailbox is skipped and never stored.
          </p>
          <p className="muted" style={{ fontSize: 12.5, marginBottom: 0 }}>
            <strong>Texts:</strong>{" "}
            {readiness.sms.ready
              ? "Twilio is set up. In the Twilio console, set your number's “A message comes in” webhook to POST "
              : `${readiness.sms.explanation} Then set your number's “A message comes in” webhook to POST `}
            <span className="mono">/api/webhooks/twilio</span> on this site.
          </p>
        </div>
      </div>

      {selected && (
        <div className="panel">
          <h2>
            {selected.context.practice ? "Practice draft" : `Reply to ${selected.recipientName ?? selected.businessName ?? selected.recipient}`}
            {selected.businessName && selected.recipientName ? <small> · {selected.businessName}</small> : null}
          </h2>
          {!selected.context.practice && (
            <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>
              To <span className="mono">{selected.recipient}</span> · would send via {sendsVia(selected)}
              {selected.leadId ? <> · <Link href={`/leads/${selected.leadId}`}>lead record</Link></> : " · not matched to a lead"}
            </p>
          )}

          {selected.context.answersCampaign && (
            <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>
              Answering your campaign email{selected.context.answersCampaign.step === "follow_up" ? " (follow-up)" : ""}:{" "}
              <Link href={`/sales/campaigns/${selected.context.answersCampaign.campaignId}`}>{selected.context.answersCampaign.campaignName}</Link>, version{" "}
              {selected.context.answersCampaign.variantKey}
              {selected.context.answersCampaign.variantName ? ` (${selected.context.answersCampaign.variantName})` : ""}.
            </p>
          )}

          {history.length > 0 && (
            <details style={{ marginBottom: 12 }}>
              <summary className="muted" style={{ cursor: "pointer", fontSize: 13 }}>Earlier in this conversation ({history.length})</summary>
              <div style={{ maxHeight: 320, overflowY: "auto", marginTop: 8 }}>
                {history.slice(-12).map((turn, i) => (
                  <div key={i} style={{ margin: "0 0 10px", paddingLeft: 10, borderLeft: `3px solid ${turn.direction === "inbound" ? "var(--hairline-strong)" : "var(--accent, #4f46e5)"}` }}>
                    <div className="muted" style={{ fontSize: 11.5 }}>
                      {turn.direction === "inbound" ? "They wrote" : "We sent"} · {relativeTime(turn.at)}{turn.subject ? ` · ${turn.subject}` : ""}
                    </div>
                    <div className="sales-pre" style={{ fontSize: 13 }}>{turn.body.slice(0, 1500)}</div>
                  </div>
                ))}
              </div>
            </details>
          )}

          <DraftView draft={selected} />

          {open && (
            <div style={{ marginTop: 16, display: "grid", gap: 14 }}>
              <form action={approveSendAction}>
                <input type="hidden" name="id" value={selected.id} />
                <input type="hidden" name="shown" value={shownDraftHash(selected)} />
                {selected.warnings.length > 0 && (
                  <label className="check-row">
                    <input type="checkbox" name="acknowledged" value="yes" disabled={disabled} />
                    <span>I have checked the warnings above.</span>
                  </label>
                )}
                <div className="btn-row">
                  <button className="btn btn-primary" type="submit" disabled={disabled}>Approve &amp; send</button>
                </div>
              </form>

              <details>
                <summary className="btn btn-secondary btn-small" style={{ display: "inline-block", cursor: "pointer" }}>Edit…</summary>
                <form action={approveSendAction} style={{ marginTop: 10 }}>
                  <input type="hidden" name="id" value={selected.id} />
                  <input type="hidden" name="mode" value="edit" />
                  {selected.channel === "email" && (
                    <div style={{ marginBottom: 8 }}>
                      <label className="field-label" htmlFor="edit-subject">Subject</label>
                      <input id="edit-subject" name="subject" className="auth-input" style={{ width: "100%" }} defaultValue={selected.subject ?? ""} disabled={disabled} />
                    </div>
                  )}
                  <label className="field-label" htmlFor="edit-body">Message</label>
                  <textarea id="edit-body" name="body" rows={8} className="auth-input" style={{ width: "100%" }} defaultValue={selected.body} disabled={disabled} />
                  {selected.warnings.length > 0 && (
                    <label className="check-row">
                      <input type="checkbox" name="acknowledged" value="yes" disabled={disabled} />
                      <span>I have checked the warnings above.</span>
                    </label>
                  )}
                  <div className="btn-row" style={{ marginTop: 8 }}>
                    <button className="btn btn-primary" type="submit" disabled={disabled}>Edit &amp; send</button>
                    <button className="btn btn-secondary" type="submit" formAction={saveDraftAction} disabled={disabled}>Save draft</button>
                  </div>
                </form>
              </details>

              <form action={reviseDraftAction} className="spend-form">
                <input type="hidden" name="id" value={selected.id} />
                <input type="hidden" name="back" value="/sales/inbox" />
                <div style={{ gridColumn: "span 2" }}>
                  <label className="field-label" htmlFor="inbox-revise">Ask for a change</label>
                  <input id="inbox-revise" name="instruction" className="auth-input" placeholder="e.g. shorter, warmer, answer the price question first" disabled={disabled} />
                </div>
                <div className="spend-form-submit btn-row">
                  <button className="btn btn-secondary" type="submit" disabled={disabled || !ctx.agent}>Revise</button>
                  <button className="btn btn-ghost" type="submit" name="instruction" value="" disabled={disabled || !ctx.agent}>Regenerate</button>
                </div>
              </form>

              <form action={rejectDraftAction} className="spend-form">
                <input type="hidden" name="id" value={selected.id} />
                <div style={{ gridColumn: "span 2" }}>
                  <label className="field-label" htmlFor="reject-reason">Reject (optional reason — helps it learn)</label>
                  <input id="reject-reason" name="reason" className="auth-input" placeholder="e.g. I'll call them myself" disabled={disabled} />
                </div>
                <div className="spend-form-submit">
                  <button className="btn btn-ghost" type="submit" disabled={disabled}>Reject</button>
                </div>
              </form>
            </div>
          )}

          {selected.status === "sent" && (
            <div style={{ marginTop: 16 }}>
              <div className="field-label">What happened next?</div>
              <p className="muted" style={{ fontSize: 12.5, margin: "4px 0 8px" }}>
                Replies are recorded automatically. Mark meetings, demos and sales here — they are credited to the techniques this
                reply used.
                {recorded.length > 0 && <> Recorded so far: {[...new Set(recorded.map((o) => OUTCOME_LABELS[o.kind]))].join(", ")}.</>}
              </p>
              <form action={recordOutcomeAction} className="btn-row">
                <input type="hidden" name="id" value={selected.id} />
                {OWNER_OUTCOMES.map((kind) => (
                  <button key={kind} className="btn btn-secondary btn-small" type="submit" name="kind" value={kind} disabled={disabled}>
                    {OUTCOME_LABELS[kind]}
                  </button>
                ))}
              </form>
            </div>
          )}

          <form action={draftFeedbackAction} className="spend-form" style={{ marginTop: 14 }}>
            <input type="hidden" name="id" value={selected.id} />
            <input type="hidden" name="back" value="/sales/inbox" />
            <div style={{ gridColumn: "span 2" }}>
              <label className="field-label" htmlFor="fb-note">
                Was this a good draft? {selected.feedback ? <span className="muted">(you said {selected.feedback === "positive" ? "👍" : "👎"})</span> : null}
              </label>
              <input id="fb-note" name="note" className="auth-input" placeholder="Optional: what made it good or bad" defaultValue={selected.feedbackNote ?? ""} disabled={disabled} />
            </div>
            <div className="spend-form-submit btn-row">
              <button className="btn btn-ghost btn-small" type="submit" name="rating" value="positive" disabled={disabled} aria-label="Good draft">👍</button>
              <button className="btn btn-ghost btn-small" type="submit" name="rating" value="negative" disabled={disabled} aria-label="Bad draft">👎</button>
            </div>
          </form>
        </div>
      )}

      {decided.filter((d) => !d.context.practice).length > 0 && (
        <div className="panel">
          <h2>Recently decided</h2>
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>To</th>
                  <th>Channel</th>
                  <th>Outcome</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {decided
                  .filter((d) => !d.context.practice)
                  .map((d) => (
                    <tr key={d.id}>
                      <td><Link href={`/sales/inbox?draft=${d.id}`}>{d.recipientName ?? d.businessName ?? d.recipient}</Link></td>
                      <td className="muted">{d.channel === "sms" ? "Text" : "Email"}</td>
                      <td><StatusBadge status={d.status} /> {d.body !== d.originalBody && <span className="muted" style={{ fontSize: 12 }}>edited</span>}</td>
                      <td className="muted">{relativeTime(d.decidedAt ?? d.updatedAt)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
