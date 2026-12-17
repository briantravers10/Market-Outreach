import Link from "next/link";
import { notFound } from "next/navigation";
import type { CampaignMessage, SalesDraft } from "@market-outreach/core";
import { KpiTile } from "../../../../../components/KpiTile";
import { Notice } from "../../../../../components/sales/Notice";
import { StatusBadge } from "../../../../../components/sales/StatusBadge";
import {
  acceptCampaignRoundAction,
  approveCampaignEmailsAction,
  dismissCampaignRoundAction,
  editCampaignEmailAction,
  removeCampaignEmailAction,
  sendCampaignTestAction,
  setCampaignStatusAction,
  unapproveCampaignEmailAction,
  writeCampaignReportAction,
} from "../../../../../lib/campaignActions";
import { isDemoMode } from "../../../../../lib/demo";
import { getSalesContext, relativeTime } from "../../../../../lib/salesData";

export const dynamic = "force-dynamic";
// Approving a whole campaign and writing the report both run in server actions.
export const maxDuration = 120;

type Row = { message: CampaignMessage; draft: SalesDraft | null };

function rowState(row: Row): { key: string; label: string } {
  const { message, draft } = row;
  if (message.sentAt) return { key: "sent", label: "sent" };
  if (!draft || draft.status === "rejected" || draft.status === "superseded") return { key: "removed", label: "removed" };
  if (message.error) return { key: "send_failed", label: "send failed" };
  if (message.approvedAt) return { key: "approved", label: "approved, queued" };
  return { key: "awaiting_approval", label: "waiting for you" };
}

function pct(value: number | null): string {
  return value === null ? "—" : `${Math.round(value * 100)}%`;
}

const FILTERS = [
  { key: "waiting", label: "Waiting for you" },
  { key: "approved", label: "Approved" },
  { key: "sent", label: "Sent" },
  { key: "all", label: "All" },
] as const;

/**
 * One campaign: how far it has got, how each version is doing, and every
 * email in it. Emails are approved here, one by one or all together.
 */
export default async function CampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ notice?: string; tone?: string; show?: string }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const ctx = await getSalesContext();
  const store = ctx.repos.sales.campaigns;
  const campaign = await store.get(id);
  if (!campaign) notFound();

  const [progress, results, messages, proposals] = await Promise.all([
    ctx.campaigns.progress(id),
    ctx.campaigns.results(id),
    store.listMessages(id),
    ctx.repos.sales.proposals.list({ status: "open", limit: 200 }),
  ]);
  const rows: Row[] = await Promise.all(messages.map(async (message) => ({ message, draft: await ctx.repos.sales.drafts.get(message.draftId) })));
  const suggestion = proposals.find((p) => p.kind === "campaign_round" && p.targetId === id) ?? null;
  const previous = campaign.previousCampaignId ? await store.get(campaign.previousCampaignId) : null;

  const show = FILTERS.some((f) => f.key === query.show) ? (query.show as (typeof FILTERS)[number]["key"]) : progress.waiting > 0 ? "waiting" : "all";
  const visible = rows.filter((row) => {
    const state = rowState(row).key;
    if (show === "waiting") return state === "awaiting_approval";
    if (show === "approved") return state === "approved" || state === "send_failed";
    if (show === "sent") return state === "sent";
    return true;
  });
  const variantName = new Map(campaign.variants.map((v) => [v.key, v.name]));
  const withWarnings = rows.filter((r) => rowState(r).key === "awaiting_approval" && (r.draft?.warnings.length ?? 0) > 0).length;
  const open = campaign.status !== "cancelled" && campaign.status !== "finished";
  const disabled = isDemoMode;
  const formId = "approve-selected";

  return (
    <div>
      <div className="page-header">
        <p style={{ margin: 0 }}>
          <Link href="/sales/campaigns">← All campaigns</Link>
        </p>
        <h1>{campaign.name}</h1>
        <p>
          <StatusBadge status={campaign.status === "ready" ? "awaiting_approval" : campaign.status === "drafting" ? "running" : campaign.status} />{" "}
          {campaign.variants.length} version{campaign.variants.length === 1 ? "" : "s"} · up to {campaign.settings.dailyLimit} a day, {campaign.settings.startHour}:00–
          {campaign.settings.endHour}:00 Eastern{campaign.settings.weekdaysOnly ? ", weekdays" : ""}
          {campaign.settings.followUpDays ? ` · one follow-up after ${campaign.settings.followUpDays} days` : ""}
          {previous ? (
            <>
              {" "}
              · round {campaign.round}, after <Link href={`/sales/campaigns/${previous.id}`}>{previous.name}</Link>
            </>
          ) : null}
        </p>
      </div>
      <Notice notice={query.notice} tone={query.tone} />
      {campaign.note ? <div className="auth-notice auth-notice-error">{campaign.note}</div> : null}

      <div className="kpi-grid">
        <KpiTile label="Written" value={`${progress.written} / ${progress.planned}`} />
        <KpiTile label="Waiting for you" value={progress.waiting} />
        <KpiTile label="Approved, queued" value={progress.approved} />
        <KpiTile label="Sent" value={progress.sent} />
        <KpiTile label="Interested replies" value={results?.totals.positive ?? 0} note={results?.totals.sent ? `of ${results.totals.sent} sent` : undefined} />
      </div>

      {open ? (
        <section className="panel">
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {progress.waiting > 0 ? (
              <form action={approveCampaignEmailsAction}>
                <input type="hidden" name="campaignId" value={id} />
                <input type="hidden" name="scope" value="all" />
                <button type="submit" className="btn btn-primary" disabled={disabled}>
                  Approve all {progress.waiting - withWarnings} ready email{progress.waiting - withWarnings === 1 ? "" : "s"}
                </button>
              </form>
            ) : null}
            <form action={setCampaignStatusAction}>
              <input type="hidden" name="campaignId" value={id} />
              {campaign.status === "paused" ? (
                <button type="submit" name="status" value="sending" className="btn" disabled={disabled}>
                  Resume sending
                </button>
              ) : (
                <button type="submit" name="status" value="paused" className="btn" disabled={disabled}>
                  Pause sending
                </button>
              )}
            </form>
            <form action={setCampaignStatusAction}>
              <input type="hidden" name="campaignId" value={id} />
              <button type="submit" name="status" value="cancelled" className="btn btn-danger" disabled={disabled}>
                Cancel campaign
              </button>
            </form>
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>
            {campaign.status === "drafting"
              ? "The AI is still writing. You can approve the ones that are ready now."
              : "Approved emails go out one at a time from your mailbox, spaced through the sending hours."}
            {withWarnings > 0 ? ` ${withWarnings} have something to check and are not included in "approve all": open them below.` : ""}
          </p>
        </section>
      ) : null}

      <section className="panel">
        <h2>How each version is doing</h2>
        {results ? (
          <>
            <p>
              <strong>{results.verdict}</strong>
            </p>
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Sent</th>
                    <th>Replied</th>
                    <th>Interested</th>
                    <th>Not interested</th>
                    <th>Said stop</th>
                    <th>Meetings / demos</th>
                    <th>Won</th>
                  </tr>
                </thead>
                <tbody>
                  {results.variants.map((v) => (
                    <tr key={v.key} className={results.leaderKey === v.key ? "row-highlight" : undefined}>
                      <td className="campaign-version-cell">
                        <strong>
                          {v.key}. {v.name}
                        </strong>
                        {results.leaderKey === v.key ? <span className="badge badge-complete" style={{ marginLeft: 6 }}>{results.confident ? "winner" : "ahead"}</span> : null}
                        <div className="muted campaign-approach">
                          {v.approach}
                        </div>
                      </td>
                      <td>
                        {v.sent}
                        {!v.enoughData && v.sent > 0 ? <div className="muted" style={{ fontSize: 11 }}>too few to judge</div> : null}
                      </td>
                      <td>
                        {v.replied} <span className="muted">({pct(v.replyRate)})</span>
                      </td>
                      <td>
                        {v.positive} <span className="muted">({pct(v.positiveRate)})</span>
                      </td>
                      <td>{v.negative}</td>
                      <td>{v.optedOut}</td>
                      <td>
                        {v.meetings} / {v.demos}
                      </td>
                      <td>{v.won}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted">
              Replies are counted once per business. &ldquo;Interested&rdquo; includes meetings, demos and sales. &ldquo;Won&rdquo; comes from deals marked won in Pipedrive.
            </p>
          </>
        ) : (
          <p className="muted">No results yet.</p>
        )}

        {campaign.report ? (
          <div className="campaign-report">
            <h3>Report</h3>
            <p>{campaign.report.summary}</p>
            <p className="muted" style={{ fontSize: 12 }}>Written {relativeTime(campaign.report.writtenAt)}.</p>
          </div>
        ) : null}
        {progress.sent > 0 ? (
          <form action={writeCampaignReportAction}>
            <input type="hidden" name="campaignId" value={id} />
            <button type="submit" className="btn" disabled={disabled}>
              {campaign.report ? "Write a fresh report" : "Write a report and suggest the next round"}
            </button>
          </form>
        ) : null}
      </section>

      {suggestion ? (
        <section className="panel">
          <h2>Suggested next round</h2>
          <p>
            <strong>{suggestion.title}</strong>
          </p>
          {suggestion.rationale ? <p>{suggestion.rationale}</p> : null}
          <ul>
            {((suggestion.payload as { variants?: Array<{ name: string; approach: string }> }).variants ?? []).map((v, i) => (
              <li key={i}>
                <strong>{v.name}</strong>: {v.approach}
              </li>
            ))}
          </ul>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <form action={acceptCampaignRoundAction} style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
              <input type="hidden" name="campaignId" value={id} />
              <input type="hidden" name="proposalId" value={suggestion.id} />
              <label className="field-label">
                New businesses
                <input name="size" type="number" min={1} max={200} defaultValue={campaign.audience.size} style={{ width: 90 }} />
              </label>
              <button type="submit" className="btn btn-primary" disabled={disabled}>
                Start this round
              </button>
            </form>
            <form action={dismissCampaignRoundAction}>
              <input type="hidden" name="campaignId" value={id} />
              <input type="hidden" name="proposalId" value={suggestion.id} />
              <button type="submit" className="btn" disabled={disabled}>
                Dismiss
              </button>
            </form>
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>A new round goes to businesses not yet contacted. You approve its emails the same way.</p>
        </section>
      ) : null}

      <section className="panel">
        <h2>The emails</h2>
        <nav className="section-tabs" aria-label="Filter emails" style={{ marginBottom: 12 }}>
          {FILTERS.map((f) => (
            <Link key={f.key} href={`/sales/campaigns/${id}?show=${f.key}`} className={`section-tab${show === f.key ? " active" : ""}`}>
              {f.label}
            </Link>
          ))}
        </nav>

        {visible.length === 0 ? (
          <p className="muted">{rows.length === 0 ? "The AI has not written any yet. Check back in a few minutes." : "Nothing here."}</p>
        ) : (
          <>
            {show === "waiting" && open ? (
              <form id={formId} action={approveCampaignEmailsAction} style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
                <input type="hidden" name="campaignId" value={id} />
                <button type="submit" className="btn btn-primary" disabled={disabled}>
                  Approve ticked emails
                </button>
                {withWarnings > 0 ? (
                  <label className="checkbox-label">
                    <input type="checkbox" name="acknowledged" /> I&rsquo;ve read the warnings on the ticked emails
                  </label>
                ) : null}
              </form>
            ) : null}
            <div className="campaign-emails">
              {visible.map((row) => {
                const { message, draft } = row;
                const state = rowState(row);
                const canChange = open && !message.sentAt && draft?.status === "pending";
                return (
                  <details key={message.draftId} className="campaign-email">
                    <summary>
                      {show === "waiting" && state.key === "awaiting_approval" && open ? (
                        <input type="checkbox" name="draftId" value={message.draftId} form={formId} aria-label={`Tick ${draft?.businessName ?? draft?.recipient ?? "email"}`} />
                      ) : null}
                      <span className="campaign-email-who">
                        <strong>{draft?.businessName ?? draft?.recipientName ?? draft?.recipient ?? "Unknown"}</strong>
                        <span className="muted"> · {draft?.recipient}</span>
                      </span>
                      <span className="campaign-email-meta">
                        {message.step === "follow_up" ? "follow-up · " : ""}
                        {message.variantKey}. {variantName.get(message.variantKey) ?? ""}
                      </span>
                      {(draft?.warnings.length ?? 0) > 0 && !message.sentAt ? <span className="badge badge-paused">check</span> : null}
                      <StatusBadge status={state.key} />
                    </summary>
                    <div className="campaign-email-body">
                      {draft ? (
                        <>
                          {draft.warnings.length > 0 && !message.sentAt ? (
                            <div className="auth-notice auth-notice-error">
                              <strong>Check before sending:</strong>
                              <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                                {draft.warnings.map((w) => (
                                  <li key={w}>{w}</li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {message.error ? <p className="muted">Last try: {message.error}</p> : null}
                          {canChange ? (
                            <form action={editCampaignEmailAction}>
                              <input type="hidden" name="campaignId" value={id} />
                              <input type="hidden" name="draftId" value={message.draftId} />
                              <label className="field-label">
                                Subject
                                <input name="subject" defaultValue={draft.subject ?? ""} maxLength={200} />
                              </label>
                              <label className="field-label">
                                Email
                                <textarea name="body" defaultValue={draft.body} rows={10} />
                              </label>
                              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                                <button type="submit" className="btn" disabled={disabled}>
                                  Save changes
                                </button>
                                {state.key === "awaiting_approval" ? (
                                  <button type="submit" formAction={approveCampaignEmailsAction} name="acknowledged" value="on" className="btn btn-primary" disabled={disabled}>
                                    Approve this one
                                  </button>
                                ) : null}
                                {state.key === "approved" || state.key === "send_failed" ? (
                                  <button type="submit" formAction={unapproveCampaignEmailAction} className="btn" disabled={disabled}>
                                    Take back approval
                                  </button>
                                ) : null}
                                <button type="submit" formAction={sendCampaignTestAction} className="btn btn-secondary" disabled={disabled}>
                                  Send a test to me
                                </button>
                                <button type="submit" formAction={removeCampaignEmailAction} className="btn btn-danger" disabled={disabled}>
                                  Remove
                                </button>
                              </div>
                              <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>
                                &ldquo;Approve this one&rdquo; approves the email as shown when the page loaded; save first if you changed it.
                              </p>
                            </form>
                          ) : (
                            <>
                              <p>
                                <strong>{draft.subject}</strong>
                              </p>
                              <pre className="campaign-email-text">{draft.body}</pre>
                              {message.sentAt ? <p className="muted">Sent {relativeTime(message.sentAt)}.</p> : null}
                            </>
                          )}
                          {draft.explanation ? <p className="muted" style={{ fontSize: 12 }}>Why it&rsquo;s written this way: {draft.explanation}</p> : null}
                        </>
                      ) : (
                        <p className="muted">This email was removed.</p>
                      )}
                    </div>
                  </details>
                );
              })}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
