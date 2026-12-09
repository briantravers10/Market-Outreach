import Link from "next/link";
import { notFound } from "next/navigation";
import { CATEGORY_LABELS } from "@market-outreach/core";
import { KpiTile } from "../../../../../components/KpiTile";
import { Notice } from "../../../../../components/sales/Notice";
import { StatusBadge } from "../../../../../components/sales/StatusBadge";
import { TechniqueForm } from "../../../../../components/sales/TechniqueForm";
import { isDemoMode } from "../../../../../lib/demo";
import { deleteTechniqueAction, setTechniqueStatusAction, updateTechniqueAction } from "../../../../../lib/salesActions";
import { getSalesContext, relativeTime } from "../../../../../lib/salesData";

export const dynamic = "force-dynamic";

/** One technique: its source, its record in use, and every field editable. */
export default async function TechniquePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ notice?: string; tone?: string }>;
}) {
  const { id } = await params;
  const { notice, tone } = await searchParams;
  const ctx = await getSalesContext();
  const t = await ctx.repos.sales.techniques.get(id);
  if (!t) notFound();
  const [item, revisions, related] = await Promise.all([
    t.sourceItemId ? ctx.repos.sales.training.getItem(t.sourceItemId) : null,
    ctx.kb.history(t.id),
    t.relatedTechniqueId ? ctx.repos.sales.techniques.get(t.relatedTechniqueId) : null,
  ]);
  const back = `/sales/knowledge/${t.id}`;

  const statusButton = (status: string, label: string, primary = false) => (
    <form action={setTechniqueStatusAction}>
      <input type="hidden" name="id" value={t.id} />
      <input type="hidden" name="status" value={status} />
      <input type="hidden" name="back" value={back} />
      <button className={`btn ${primary ? "btn-primary" : "btn-secondary"}`} type="submit" disabled={isDemoMode}>{label}</button>
    </form>
  );

  return (
    <div>
      <div className="page-header">
        <p className="muted" style={{ marginBottom: 4 }}><Link href={t.status === "pending_review" ? "/sales/training/review" : "/sales/training/library"}>← {t.status === "pending_review" ? "Review" : "Knowledge Library"}</Link></p>
        <h1>{t.name}</h1>
        <p>
          {CATEGORY_LABELS[t.category]} · <StatusBadge status={t.status} /> · {t.origin === "manual" ? "written by you" : t.origin === "proposed" ? "proposed from results" : t.origin === "learned_from_edit" ? "learned from your edit" : "learned from training material"}
          {t.revision > 1 && ` · revision ${t.revision}`}
          {t.reviewedBy && ` · reviewed by ${t.reviewedBy} ${relativeTime(t.reviewedAt)}`}
        </p>
      </div>

      <Notice notice={notice} tone={tone} />

      <div className="btn-row" style={{ marginBottom: 16, flexWrap: "wrap" }}>
        {t.status !== "approved" && statusButton("approved", "Approve", true)}
        {t.status === "approved" && statusButton("disabled", "Disable")}
        {t.status !== "rejected" && t.status !== "approved" && statusButton("rejected", "Reject")}
        {(t.status === "disabled" || t.status === "rejected") && statusButton("pending_review", "Back to review")}
        <form action={deleteTechniqueAction}>
          <input type="hidden" name="id" value={t.id} />
          <button className="btn btn-ghost" type="submit" disabled={isDemoMode}>Delete</button>
        </form>
      </div>

      <div className="grid-2">
        <div className="panel">
          <h2>Where it came from</h2>
          {t.origin === "manual" ? (
            <p className="muted">You wrote this one.</p>
          ) : (
            <div className="field-grid">
              <div className="field-item">
                <div className="field-label">Source</div>
                <div className="field-value">
                  {t.sourceUrl ? <a href={t.sourceUrl} target="_blank" rel="noreferrer noopener">{t.sourceLabel ?? t.sourceUrl}</a> : t.sourceLabel ?? "—"}
                </div>
              </div>
              {item && (
                <div className="field-item">
                  <div className="field-label">Item</div>
                  <div className="field-value">{item.title ?? item.permalink ?? item.kind} ({item.coverage.replace(/_/g, " ")})</div>
                </div>
              )}
              {t.sourceExcerpt && (
                <div className="field-item" style={{ gridColumn: "1 / -1" }}>
                  <div className="field-label">The passage it was learned from</div>
                  <blockquote className="field-value" style={{ margin: 0, fontStyle: "italic" }}>“{t.sourceExcerpt}”</blockquote>
                </div>
              )}
            </div>
          )}
          <p className="muted" style={{ fontSize: 12.5, marginBottom: 0 }}>
            Searchable by meaning: {t.embedding ? `yes (${t.embeddingModel})` : ctx.gateway.hasEmbeddings ? "queued" : "no — semantic search is off"}
          </p>
        </div>
        <div className="panel">
          <h2>In use</h2>
          <div className="kpi-grid">
            <KpiTile label="Used in drafts" value={String(t.timesUsed)} />
            <KpiTile label="Sent as written" value={String(t.timesApproved)} />
            <KpiTile label="Edited first" value={String(t.timesEdited)} />
            <KpiTile label="Replies" value={String(t.replies)} note={`${t.positiveReplies} positive`} />
            <KpiTile label="Meetings / demos" value={String(t.meetingsBooked + t.demosBooked)} />
          </div>
          <p className="muted" style={{ fontSize: 12.5, marginBottom: 0 }}>
            These count what happened after drafts that used this technique. Small numbers are noise, and a reply after a
            message does not prove the technique caused it.
          </p>
        </div>
      </div>

      {t.relation !== "new" && (
        <div className="panel">
          <h2>Compared with what you already approved</h2>
          <p style={{ marginBottom: 0 }}>
            {t.relation === "duplicate" ? "Looks like a duplicate of" : t.relation === "conflicts" ? "Conflicts with" : "Builds on"}{" "}
            {related ? <Link href={`/sales/knowledge/${related.id}`}>{related.name}</Link> : "a lesson that has since been removed"}
            {t.relationNote ? ` — ${t.relationNote}` : "."}
          </p>
        </div>
      )}

      <div className="panel">
        <h2>Previous versions <small>{revisions.length}</small></h2>
        {revisions.length === 0 ? (
          <p className="empty-state">No changes recorded yet. Every edit, AI revision and status change from now on is kept here.</p>
        ) : (
          <div className="revision-list">
            {revisions.map((r) => {
              const snap = r.snapshot as Record<string, unknown>;
              return (
                <details key={r.id} className="revision">
                  <summary>
                    <span className="mono">v{r.revision}</span>{" "}
                    {{ created: "Created", ai_revision: "Revised by AI", edited: "Edited", status: "Status" }[r.changeKind]}
                    {r.note ? ` — ${r.note}` : ""} <span className="muted">· {r.changedBy ?? "system"} · {relativeTime(r.createdAt)}</span>
                  </summary>
                  <dl className="revision-body">
                    {(["name", "explanation", "whyItWorks", "exampleObjection", "recommendedResponse", "whenToUse", "whenNotToUse", "status"] as const).map((key) =>
                      snap[key] ? (
                        <div key={key}>
                          <dt>{key.replace(/([A-Z])/g, " $1").toLowerCase()}</dt>
                          <dd>{String(snap[key])}</dd>
                        </div>
                      ) : null
                    )}
                  </dl>
                </details>
              );
            })}
          </div>
        )}
      </div>

      <div className="panel">
        <h2>Edit</h2>
        <p className="muted" style={{ fontSize: 13 }}>
          Editing keeps its status. Changing an approved technique changes what the AI Sales Agent says from the next
          draft on.
        </p>
        <TechniqueForm action={updateTechniqueAction} technique={t} submitLabel="Save changes" disabled={isDemoMode} />
      </div>
    </div>
  );
}
