import Link from "next/link";
import { CATEGORY_LABELS, MIN_PROPOSAL_EVIDENCE, MIN_SAMPLE, computeSalesAnalytics, type GroupStats, type Rate, type TechniqueCategory } from "@market-outreach/core";
import { KpiTile } from "../../../../components/KpiTile";
import { Notice } from "../../../../components/sales/Notice";
import { isDemoMode } from "../../../../lib/demo";
import { acceptProposalAction, dismissProposalAction, generateProposalsAction } from "../../../../lib/salesActions";
import { formatMicros, getSalesContext, relativeTime } from "../../../../lib/salesData";

export const dynamic = "force-dynamic";
// "Suggest changes now" is one model call inside the server action.
export const maxDuration = 120;

const PERIODS = [7, 30, 90] as const;

function pct(r: Rate): string {
  if (r.value === null) return "—";
  return `${Math.round(r.value * 100)}%`;
}

function RateCell({ r }: { r: Rate }) {
  return (
    <td>
      {pct(r)} <span className="muted" style={{ fontSize: 11.5 }}>({r.numerator}/{r.denominator}{r.smallSample && r.denominator > 0 ? ", too few" : ""})</span>
    </td>
  );
}

function GroupTable({ rows, label }: { rows: GroupStats[]; label: string }) {
  if (rows.length === 0) return <p className="muted" style={{ fontSize: 13 }}>Nothing yet in this period.</p>;
  return (
    <div style={{ overflowX: "auto" }}>
      <table>
        <thead>
          <tr>
            <th>{label}</th>
            <th>Drafted</th>
            <th>Sent</th>
            <th>Approved</th>
            <th>Edited</th>
            <th>Replied</th>
            <th>Positive</th>
            <th>Meetings</th>
            <th>Demos</th>
            <th>Customers</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((g) => (
            <tr key={g.key}>
              <td>{g.key}</td>
              <td>{g.drafted}</td>
              <td>{g.sent}</td>
              <RateCell r={g.approvalRate} />
              <RateCell r={g.editRate} />
              <RateCell r={g.replyRate} />
              <RateCell r={g.positiveRate} />
              <td>{g.meetings}</td>
              <td>{g.demos}</td>
              <td>{g.conversions}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Performance & Analytics: how the agent's drafts fare with the owner and with
 * customers, by channel, industry and technique, and the playbook changes
 * suggested from that — for the owner to accept or dismiss.
 */
export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<{ notice?: string; tone?: string; days?: string }> }) {
  const params = await searchParams;
  const days = PERIODS.includes(Number(params.days) as (typeof PERIODS)[number]) ? Number(params.days) : 30;
  const ctx = await getSalesContext();
  const [a, proposals, ai] = await Promise.all([
    computeSalesAnalytics(ctx.repos.sales, { sinceDays: days }),
    ctx.repos.sales.proposals.list({ status: "open", limit: 50 }),
    ctx.gateway.status(),
  ]);
  const t = a.totals;
  const targets = new Map(
    (await Promise.all(proposals.filter((p) => p.targetId).map((p) => ctx.repos.sales.techniques.get(p.targetId!)))).filter(Boolean).map((x) => [x!.id, x!])
  );

  return (
    <div>
      <div className="page-header">
        <h1>Performance &amp; Analytics</h1>
        <p>
          How the AI Sales Agent’s replies are doing — with you (approved, edited, rejected) and with customers (replies,
          meetings, demos, new customers).
        </p>
      </div>

      <Notice notice={params.notice} tone={params.tone} />

      <div className="btn-row" style={{ marginBottom: 14 }}>
        {PERIODS.map((p) => (
          <Link key={p} href={`/sales/analytics?days=${p}`} className={`btn btn-small ${p === days ? "btn-primary" : "btn-ghost"}`}>
            Last {p} days
          </Link>
        ))}
      </div>

      <div className="auth-notice" style={{ marginBottom: 16 }}>
        <strong>Read these as signals, not proof.</strong> A meeting after a reply shows the two went together, not that the
        technique caused it — timing, the lead and the season all play a part. Rates based on fewer than {MIN_SAMPLE} sent
        replies are marked “too few”. Meetings, demos and new customers are counted only when you mark them on a sent reply
        in Inbox &amp; Drafts.
      </div>

      <div className="kpi-grid">
        <KpiTile label="Replies drafted" value={String(t.drafted)} />
        <KpiTile label="Sent" value={String(t.sent)} note={`${pct(t.approvalRate)} of decided drafts`} />
        <KpiTile label="Edited before sending" value={pct(t.editRate)} note={`${t.edited} of ${t.sent} sent`} />
        <KpiTile label="Rejected" value={String(t.rejected)} />
        <KpiTile label="Got a reply" value={pct(t.replyRate)} note={`${t.replyRate.numerator} of ${t.sent} sent`} />
        <KpiTile label="Positive replies" value={pct(t.positiveRate)} note={`${t.positiveRate.numerator} of ${t.sent} sent`} />
        <KpiTile label="Meetings · demos · customers" value={`${t.meetings} · ${t.demos} · ${t.conversions}`} />
        <KpiTile label="Opted out" value={String(t.optOuts)} />
        <KpiTile label="AI spend" value={formatMicros(t.aiSpendMicros)} note={`${t.aiCalls} calls`} />
      </div>

      <div className="panel">
        <h2>Suggested playbook changes <small>{proposals.length}</small></h2>
        <p className="muted" style={{ fontSize: 13 }}>
          Drawn from your edits, rejections, ratings and the replies that led somewhere. Nothing in the knowledge base changes
          until you accept a suggestion; approved techniques and product facts are never rewritten automatically. Checked every
          Monday once there are at least {MIN_PROPOSAL_EVIDENCE} useful examples.
        </p>
        <form action={generateProposalsAction} style={{ marginBottom: 12 }}>
          <button className="btn btn-secondary btn-small" type="submit" disabled={isDemoMode || !ai.canSpend}>Suggest changes now</button>
          {!ai.canSpend && <span className="muted" style={{ fontSize: 12.5, marginLeft: 8 }}>{ai.explanation}</span>}
        </form>
        {proposals.map((p) => {
          const technique = (p.payload.technique ?? {}) as { name?: string; category?: string; recommendedResponse?: string; whenToUse?: string; whenNotToUse?: string; whyItWorks?: string };
          const target = p.targetId ? targets.get(p.targetId) : null;
          return (
            <div key={p.id} style={{ borderTop: "1px solid var(--hairline)", padding: "12px 0" }}>
              <div style={{ fontWeight: 600 }}>
                {p.kind === "technique_update" ? "Change: " : "New: "}
                {p.title}
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                {p.kind === "technique_update" && target ? <>Updates <Link href={`/sales/knowledge/${target.id}`}>{target.name}</Link> · </> : null}
                {technique.category ? CATEGORY_LABELS[technique.category as TechniqueCategory] ?? technique.category : ""} · based on {p.evidence.length} example(s) · {relativeTime(p.createdAt)}
              </div>
              <p style={{ fontSize: 13, margin: "6px 0" }}>{p.rationale}</p>
              {technique.recommendedResponse && (
                <div className="sales-pre" style={{ fontSize: 13, background: "var(--surface-raised)", border: "1px solid var(--hairline)", borderRadius: 6, padding: 10 }}>
                  {technique.recommendedResponse}
                </div>
              )}
              {(technique.whenToUse || technique.whenNotToUse) && (
                <p className="muted" style={{ fontSize: 12.5, margin: "6px 0" }}>
                  {technique.whenToUse ? <>Use when: {technique.whenToUse}. </> : null}
                  {technique.whenNotToUse ? <>Avoid when: {technique.whenNotToUse}.</> : null}
                </p>
              )}
              {p.kind === "technique_update" && target && (
                <details style={{ fontSize: 12.5 }}>
                  <summary className="muted" style={{ cursor: "pointer" }}>Current wording</summary>
                  <div className="sales-pre">{target.recommendedResponse}</div>
                </details>
              )}
              <div className="btn-row" style={{ marginTop: 8 }}>
                <form action={acceptProposalAction}>
                  <input type="hidden" name="id" value={p.id} />
                  <button className="btn btn-primary btn-small" type="submit" disabled={isDemoMode}>Accept</button>
                </form>
                <form action={dismissProposalAction}>
                  <input type="hidden" name="id" value={p.id} />
                  <button className="btn btn-ghost btn-small" type="submit" disabled={isDemoMode}>Dismiss</button>
                </form>
              </div>
            </div>
          );
        })}
      </div>

      <div className="panel">
        <h2>By channel</h2>
        <GroupTable rows={a.byChannel} label="Channel" />
      </div>

      <div className="panel">
        <h2>By industry</h2>
        <GroupTable rows={a.byIndustry} label="Industry" />
      </div>

      <div className="panel">
        <h2>By technique <small>since each was first used</small></h2>
        <p className="muted" style={{ fontSize: 12.5 }}>
          A reply usually uses more than one technique, so each one shares the credit for what followed.
        </p>
        {a.byTechnique.length === 0 ? (
          <p className="muted" style={{ fontSize: 13 }}>No technique has been used in a draft yet.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Technique</th>
                  <th>Drafted</th>
                  <th>Sent</th>
                  <th>Approved</th>
                  <th>Edited</th>
                  <th>Replied</th>
                  <th>Meetings</th>
                  <th>Demos</th>
                  <th>Customers</th>
                </tr>
              </thead>
              <tbody>
                {a.byTechnique.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/sales/knowledge/${r.id}`}>{r.name}</Link>
                      <div className="muted" style={{ fontSize: 11.5 }}>{CATEGORY_LABELS[r.category as TechniqueCategory] ?? r.category}</div>
                    </td>
                    <td>{r.drafted}</td>
                    <td>{r.sent}</td>
                    <RateCell r={r.approvalRate} />
                    <RateCell r={r.editRate} />
                    <RateCell r={r.replyRate} />
                    <td>{r.meetings}</td>
                    <td>{r.demos}</td>
                    <td>{r.conversions}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {a.aiSpendByPurpose.length > 0 && (
        <div className="panel">
          <h2>AI spend by task</h2>
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Calls</th>
                  <th>Estimated cost</th>
                </tr>
              </thead>
              <tbody>
                {a.aiSpendByPurpose.map((s) => (
                  <tr key={s.purpose}>
                    <td>{s.purpose.replace(/_/g, " ")}</td>
                    <td>{s.calls}</td>
                    <td>{formatMicros(s.costMicros)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Estimated from token counts and list prices; your provider’s invoice is the final word.</p>
        </div>
      )}
    </div>
  );
}
