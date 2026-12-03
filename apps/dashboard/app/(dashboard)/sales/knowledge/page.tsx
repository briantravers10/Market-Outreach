import Link from "next/link";
import { CATEGORY_LABELS, TECHNIQUE_CATEGORIES, type SalesTechnique, type TechniqueCategory, type TechniqueStatus } from "@market-outreach/core";
import { KpiTile } from "../../../../components/KpiTile";
import { Notice } from "../../../../components/sales/Notice";
import { StatusBadge } from "../../../../components/sales/StatusBadge";
import { TechniqueForm } from "../../../../components/sales/TechniqueForm";
import { isDemoMode } from "../../../../lib/demo";
import { createTechniqueAction, setTechniqueStatusAction } from "../../../../lib/salesActions";
import { getSalesContext } from "../../../../lib/salesData";

export const dynamic = "force-dynamic";

const STATUSES: Array<{ value: TechniqueStatus | ""; label: string }> = [
  { value: "", label: "All" },
  { value: "pending_review", label: "Pending review" },
  { value: "approved", label: "Approved" },
  { value: "disabled", label: "Disabled" },
  { value: "rejected", label: "Rejected" },
];

/**
 * The Sales Knowledge Base: every technique the Training Agent extracted or you
 * wrote, with where it came from. Only APPROVED techniques are ever retrieved
 * by the response agent; this page is where they get that way.
 */
export default async function KnowledgePage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; category?: string; notice?: string; tone?: string }>;
}) {
  const params = await searchParams;
  const ctx = await getSalesContext();
  const sales = ctx.repos.sales;
  const q = (params.q ?? "").trim().slice(0, 300);
  const status = STATUSES.some((s) => s.value === params.status) ? (params.status as TechniqueStatus | "") : "";
  const category = (TECHNIQUE_CATEGORIES as readonly string[]).includes(params.category ?? "") ? (params.category as TechniqueCategory) : undefined;

  const [pending, approved, disabled, rejected] = await Promise.all([
    sales.techniques.count({ status: "pending_review" }),
    sales.techniques.count({ status: "approved" }),
    sales.techniques.count({ status: "disabled" }),
    sales.techniques.count({ status: "rejected" }),
  ]);

  let rows: Array<{ technique: SalesTechnique; score: number | null }>;
  let searchMode: string | null = null;
  if (q) {
    // With embeddings on, each search embeds the query: a few hundred tokens,
    // a tiny fraction of a cent, counted against the AI budget like any call.
    // Searches run on submit, never per keystroke.
    const found = await ctx.kb.search(q, {
      category,
      approvedOnly: status === "approved",
      limit: 50,
      useEmbeddings: ctx.gateway.hasEmbeddings,
    });
    searchMode = found.mode;
    rows = found.results
      .filter((r) => !status || r.item.status === status)
      .map((r) => ({ technique: r.item, score: r.score }));
  } else {
    const list = await sales.techniques.list({ status: status || undefined, category, limit: 200 });
    rows = list.map((technique) => ({ technique, score: null }));
  }

  return (
    <div>
      <div className="page-header">
        <h1>Sales Knowledge Base</h1>
        <p>
          Techniques learned from your <Link href="/sales/training">training sources</Link> or written by you. Review what
          the Training Agent found: approve what fits Trellis, edit what nearly does, reject the rest. The AI Sales Agent
          only ever draws on approved techniques.
        </p>
      </div>

      <Notice notice={params.notice} tone={params.tone} />

      <div className="kpi-grid">
        <KpiTile label="Pending review" value={String(pending)} />
        <KpiTile label="Approved" value={String(approved)} />
        <KpiTile label="Disabled" value={String(disabled)} />
        <KpiTile label="Rejected" value={String(rejected)} />
      </div>

      <div className="panel">
        <form className="filter-bar" method="get">
          <div className="filter-field" style={{ flex: "1 1 240px" }}>
            <label htmlFor="kb-q">Search</label>
            <input id="kb-q" name="q" defaultValue={q} placeholder="e.g. “we already use Square” or “too expensive”" />
          </div>
          <div className="filter-field">
            <label htmlFor="kb-status">Status</label>
            <select id="kb-status" name="status" defaultValue={status}>
              {STATUSES.map((s) => (
                <option key={s.value} value={s.value}>{s.label}</option>
              ))}
            </select>
          </div>
          <div className="filter-field">
            <label htmlFor="kb-category">Category</label>
            <select id="kb-category" name="category" defaultValue={category ?? ""}>
              <option value="">All</option>
              {TECHNIQUE_CATEGORIES.map((c) => (
                <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
              ))}
            </select>
          </div>
          <button className="btn btn-secondary" type="submit">Search</button>
        </form>
        {searchMode && (
          <p className="muted" style={{ fontSize: 12.5, marginBottom: 0 }}>
            {searchMode === "hybrid"
              ? "Ranked by meaning and wording together."
              : "Ranked by wording only — semantic search is off (it needs OPENAI_API_KEY), so a search for “too pricey” will not find “expensive”."}
          </p>
        )}
      </div>

      <div className="panel">
        <h2>
          Techniques <small>{rows.length}{rows.length === 200 ? "+" : ""}</small>
        </h2>
        {rows.length === 0 ? (
          <p className="empty-state">
            {q || status || category
              ? "Nothing matches."
              : "The knowledge base is empty. Add training material, or write a technique below."}
          </p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Technique</th>
                  <th>Category</th>
                  <th>Status</th>
                  <th>Source</th>
                  <th>Used</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ technique: t }) => (
                  <tr key={t.id}>
                    <td style={{ minWidth: 220 }}>
                      <Link href={`/sales/knowledge/${t.id}`}><strong>{t.name}</strong></Link>
                      <div className="muted" style={{ fontSize: 12.5 }}>{(t.recommendedResponse || t.explanation).slice(0, 160)}</div>
                    </td>
                    <td className="muted">{CATEGORY_LABELS[t.category]}</td>
                    <td><StatusBadge status={t.status} /></td>
                    <td className="muted" style={{ fontSize: 12.5 }}>
                      {t.origin === "manual" ? "You" : t.sourceUrl ? <a href={t.sourceUrl} target="_blank" rel="noreferrer noopener">{t.sourceLabel ?? "source"}</a> : t.sourceLabel ?? t.origin}
                    </td>
                    <td className="mono">{t.timesUsed}</td>
                    <td>
                      <div className="btn-row">
                        {t.status !== "approved" && (
                          <form action={setTechniqueStatusAction}>
                            <input type="hidden" name="id" value={t.id} />
                            <input type="hidden" name="status" value="approved" />
                            <button className="btn btn-small btn-primary" type="submit" disabled={isDemoMode}>Approve</button>
                          </form>
                        )}
                        {t.status === "pending_review" && (
                          <form action={setTechniqueStatusAction}>
                            <input type="hidden" name="id" value={t.id} />
                            <input type="hidden" name="status" value="rejected" />
                            <button className="btn btn-small" type="submit" disabled={isDemoMode}>Reject</button>
                          </form>
                        )}
                        <Link className="btn btn-small btn-ghost" href={`/sales/knowledge/${t.id}`}>Open</Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="panel">
        <h2>Write a technique</h2>
        <p className="muted" style={{ fontSize: 13 }}>Techniques you write are approved immediately.</p>
        <TechniqueForm action={createTechniqueAction} submitLabel="Add technique" disabled={isDemoMode} />
      </div>
    </div>
  );
}
