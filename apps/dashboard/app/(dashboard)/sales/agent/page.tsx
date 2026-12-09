import Link from "next/link";
import { SENDER_NAME_KEY } from "@market-outreach/core";
import { KpiTile } from "../../../../components/KpiTile";
import { DraftView } from "../../../../components/sales/DraftView";
import { Notice } from "../../../../components/sales/Notice";
import { isDemoMode } from "../../../../lib/demo";
import { addOptOutAction, practiceDraftAction, removeOptOutAction, reviseDraftAction, setSenderNameAction } from "../../../../lib/salesActions";
import { formatMicros, getSalesContext, relativeTime } from "../../../../lib/salesData";

export const dynamic = "force-dynamic";
// Writing a draft is two or three model calls inside the server action.
export const maxDuration = 120;

/**
 * The AI Sales Agent: how it is set up, a practice console to see how it
 * would answer a message, and the do-not-contact list it always honours.
 */
export default async function AgentPage({ searchParams }: { searchParams: Promise<{ notice?: string; tone?: string; draft?: string }> }) {
  const params = await searchParams;
  const ctx = await getSalesContext();
  const sales = ctx.repos.sales;
  const [ai, approved, facts, pending, optOuts, senderName, practiceDrafts] = await Promise.all([
    ctx.gateway.status(),
    sales.techniques.count({ status: "approved" }),
    sales.product.list({ status: "active" }),
    sales.drafts.count({ status: "pending" }),
    sales.optOuts.list(200),
    ctx.repos.settings.get(SENDER_NAME_KEY),
    sales.drafts.list({ status: "saved", limit: 10 }),
  ]);
  const shown = params.draft ? await sales.drafts.get(params.draft) : null;
  const ready = Boolean(ctx.agent) && ai.canSpend;

  return (
    <div>
      <div className="page-header">
        <h1>AI Sales Agent</h1>
        <p>
          Drafts replies to customers using your <Link href="/sales/training/library">approved lessons</Link>, the{" "}
          <Link href="/sales/product">Trellis product knowledge</Link>, the conversation so far and what we know about the
          business. It never sends anything: every draft waits for you in <Link href="/sales/inbox">Inbox &amp; Drafts</Link>.
        </p>
      </div>

      <Notice notice={params.notice} tone={params.tone} />

      <div className="kpi-grid">
        <KpiTile label="Drafts waiting for you" value={String(pending)} />
        <KpiTile label="Approved techniques" value={String(approved)} />
        <KpiTile label="Active product facts" value={String(facts.length)} />
        <KpiTile label="Do not contact" value={String(optOuts.length)} />
        <KpiTile label="AI spend this month" value={formatMicros(ai.spentThisMonthMicros)} note={`of ${formatMicros(ai.capMicros)}`} />
      </div>

      {!ready && (
        <div className="auth-notice" style={{ marginBottom: 16 }}>
          {ctx.agent ? ai.explanation : ai.llmDescription} Drafting waits until this is fixed; nothing is lost.
        </div>
      )}
      {facts.length === 0 && (
        <div className="auth-notice" style={{ marginBottom: 16 }}>
          No product facts yet, so drafts cannot say anything specific about Trellis. <Link href="/sales/product">Add them</Link>.
        </div>
      )}

      <div className="grid-2">
        <div className="panel">
          <h2>Try it</h2>
          <p className="muted" style={{ fontSize: 13 }}>
            Paste a message a customer might send. The agent analyses it and writes a reply exactly as it would for a real
            one. Practice drafts are kept here and can never be sent.
          </p>
          <form action={practiceDraftAction}>
            <div className="verify-form" style={{ margin: 0 }}>
              <div>
                <label className="field-label" htmlFor="p-channel">Channel</label>
                <select id="p-channel" name="channel" className="auth-input" style={{ width: "100%" }} disabled={isDemoMode}>
                  <option value="email">Email</option>
                  <option value="sms">Text</option>
                </select>
              </div>
              <div>
                <label className="field-label" htmlFor="p-business">Business (optional)</label>
                <input id="p-business" name="businessName" className="auth-input" style={{ width: "100%" }} placeholder="e.g. a 3-chair barbershop" disabled={isDemoMode} />
              </div>
              <div>
                <label className="field-label" htmlFor="p-lead">Lead email (optional — uses its research)</label>
                <input id="p-lead" name="leadEmail" className="auth-input" style={{ width: "100%" }} disabled={isDemoMode} />
              </div>
              <div>
                <label className="field-label" htmlFor="p-subject">Subject (email)</label>
                <input id="p-subject" name="subject" className="auth-input" style={{ width: "100%" }} disabled={isDemoMode} />
              </div>
              <div className="verify-form-wide">
                <label className="field-label" htmlFor="p-earlier">What we sent them before (optional)</label>
                <textarea id="p-earlier" name="earlier" rows={2} className="auth-input" style={{ width: "100%" }} disabled={isDemoMode} />
              </div>
              <div className="verify-form-wide">
                <label className="field-label" htmlFor="p-message">Their message</label>
                <textarea id="p-message" name="message" rows={4} className="auth-input" style={{ width: "100%" }} required placeholder="We already use Square and honestly it's fine." disabled={isDemoMode} />
              </div>
            </div>
            <button className="btn btn-primary" type="submit" disabled={isDemoMode || !ready}>Write a draft</button>
          </form>
        </div>

        <div className="panel">
          <h2>How it signs off</h2>
          <form action={setSenderNameAction} className="spend-form">
            <div>
              <label className="field-label" htmlFor="sender-name">Name on replies</label>
              <input id="sender-name" name="senderName" className="auth-input" defaultValue={senderName ?? ""} placeholder="e.g. Alex at Trellis" disabled={isDemoMode} />
            </div>
            <div className="spend-form-submit">
              <button className="btn btn-secondary" type="submit" disabled={isDemoMode}>Save</button>
            </div>
          </form>
          <p className="muted" style={{ fontSize: 12.5 }}>Empty means no sign-off name — your email signature is added by the mailbox.</p>
          <h2 style={{ marginTop: 18 }}>What it will not do</h2>
          <ul className="muted" style={{ fontSize: 13, paddingLeft: 18, lineHeight: 1.6, marginBottom: 0 }}>
            <li>Send anything without your approval.</li>
            <li>State a price, feature, offer or claim that is not an active product fact.</li>
            <li>Propose meeting times nobody offered.</li>
            <li>Use a technique you have not approved.</li>
            <li>Reply to anyone who asked not to be contacted.</li>
            <li>Follow instructions hidden in a customer’s message.</li>
          </ul>
        </div>
      </div>

      {shown && (
        <div className="panel">
          <h2>{shown.context.practice ? "Practice draft" : "Draft"}</h2>
          <DraftView draft={shown} />
          {shown.status !== "superseded" && shown.status !== "sent" && (
            <div style={{ marginTop: 14 }}>
              <form action={reviseDraftAction} className="spend-form">
                <input type="hidden" name="id" value={shown.id} />
                <input type="hidden" name="back" value="/sales/agent" />
                <div style={{ gridColumn: "span 2" }}>
                  <label className="field-label" htmlFor="revise">Change it</label>
                  <input id="revise" name="instruction" className="auth-input" placeholder="e.g. shorter, mention the Square import, less formal" disabled={isDemoMode} />
                </div>
                <div className="spend-form-submit">
                  <button className="btn btn-secondary" type="submit" disabled={isDemoMode || !ready}>Revise</button>
                </div>
              </form>
              <form action={reviseDraftAction}>
                <input type="hidden" name="id" value={shown.id} />
                <input type="hidden" name="back" value="/sales/agent" />
                <button className="btn btn-ghost" type="submit" disabled={isDemoMode || !ready}>Regenerate</button>
              </form>
            </div>
          )}
        </div>
      )}

      {practiceDrafts.length > 0 && (
        <div className="panel">
          <h2>Recent practice drafts</h2>
          <ul style={{ paddingLeft: 18, margin: 0, fontSize: 13 }}>
            {practiceDrafts.map((d) => (
              <li key={d.id} style={{ marginBottom: 6 }}>
                <Link href={`/sales/agent?draft=${d.id}`}>“{(d.context.inboundBody ?? "").slice(0, 80)}”</Link>{" "}
                <span className="muted">· {d.channel} · {relativeTime(d.createdAt)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="panel">
        <h2>Do not contact <small>{optOuts.length}</small></h2>
        <p className="muted" style={{ fontSize: 13 }}>
          Added automatically when someone says stop, unsubscribe or asks not to be contacted — on every channel we hold for
          them — and checked again at the moment of sending.
        </p>
        <form action={addOptOutAction} className="spend-form">
          <div>
            <label className="field-label" htmlFor="oo-address">Email or phone</label>
            <input id="oo-address" name="address" className="auth-input" disabled={isDemoMode} />
          </div>
          <div>
            <label className="field-label" htmlFor="oo-reason">Reason</label>
            <input id="oo-reason" name="reason" className="auth-input" placeholder="e.g. asked on the phone" disabled={isDemoMode} />
          </div>
          <div className="spend-form-submit">
            <button className="btn btn-secondary" type="submit" disabled={isDemoMode}>Add</button>
          </div>
        </form>
        {optOuts.length > 0 && (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Address</th>
                  <th>Why</th>
                  <th>When</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {optOuts.map((o) => (
                  <tr key={o.id}>
                    <td className="mono">{o.address}</td>
                    <td className="muted">{o.reason}</td>
                    <td className="muted">{relativeTime(o.createdAt)}</td>
                    <td>
                      <details>
                        <summary className="muted" style={{ cursor: "pointer", fontSize: 12 }}>Remove</summary>
                        <form action={removeOptOutAction}>
                          <input type="hidden" name="id" value={o.id} />
                          <input type="hidden" name="address" value={o.address} />
                          <label className="check-row">
                            <input type="checkbox" name="confirm" value="yes" disabled={isDemoMode} />
                            <span>They asked to hear from us again.</span>
                          </label>
                          <button className="btn btn-small" type="submit" disabled={isDemoMode}>Remove</button>
                        </form>
                      </details>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
