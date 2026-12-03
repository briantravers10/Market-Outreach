import { PRODUCT_SECTIONS, PRODUCT_SECTION_LABELS, type ProductKnowledgeEntry, type ProductSection } from "@market-outreach/core";
import { KpiTile } from "../../../../components/KpiTile";
import { Notice } from "../../../../components/sales/Notice";
import { StatusBadge } from "../../../../components/sales/StatusBadge";
import { isDemoMode } from "../../../../lib/demo";
import { createProductEntryAction, deleteProductEntryAction, updateProductEntryAction } from "../../../../lib/salesActions";
import { getSalesContext, relativeTime } from "../../../../lib/salesData";

export const dynamic = "force-dynamic";

const SECTION_HINTS: Record<ProductSection, string> = {
  features: "What Trellis does, in plain words. One feature per entry.",
  pricing: "Every plan and price exactly as you charge it. The agent will quote nothing that is not here.",
  target_industries: "Who Trellis is for, and why it suits them.",
  integrations: "Tools Trellis connects to or imports from — only ones that work today.",
  faq: "Questions prospects ask, with the answer you want given.",
  competitive_advantages: "Why someone would choose Trellis — facts, not adjectives.",
  limitations: "What Trellis does not do. The agent uses this to avoid over-promising.",
  approved_offers: "Discounts, trials or incentives the agent may mention. If it is not here, it is never offered.",
  approved_claims: "Statements about results or reliability you are comfortable having made in writing.",
};

function EntryForm({ entry, section }: { entry?: ProductKnowledgeEntry; section?: ProductSection }) {
  return (
    <form action={entry ? updateProductEntryAction : createProductEntryAction} className="verify-form">
      {entry && <input type="hidden" name="id" value={entry.id} />}
      <div>
        <label className="field-label" htmlFor={`pk-section-${entry?.id ?? "new"}`}>Section</label>
        <select id={`pk-section-${entry?.id ?? "new"}`} name="section" className="auth-input" style={{ width: "100%" }} defaultValue={entry?.section ?? section ?? "features"} disabled={isDemoMode}>
          {PRODUCT_SECTIONS.map((s) => (
            <option key={s} value={s}>{PRODUCT_SECTION_LABELS[s]}</option>
          ))}
        </select>
      </div>
      <div>
        <label className="field-label" htmlFor={`pk-status-${entry?.id ?? "new"}`}>Status</label>
        <select id={`pk-status-${entry?.id ?? "new"}`} name="status" className="auth-input" style={{ width: "100%" }} defaultValue={entry?.status ?? "active"} disabled={isDemoMode}>
          <option value="active">Active — the agent may use it</option>
          <option value="draft">Draft — not used yet</option>
          <option value="archived">Archived — no longer true</option>
        </select>
      </div>
      <div className="verify-form-wide">
        <label className="field-label" htmlFor={`pk-title-${entry?.id ?? "new"}`}>Title</label>
        <input id={`pk-title-${entry?.id ?? "new"}`} name="title" className="auth-input" style={{ width: "100%" }} required defaultValue={entry?.title ?? ""} disabled={isDemoMode} />
      </div>
      <div className="verify-form-wide">
        <label className="field-label" htmlFor={`pk-body-${entry?.id ?? "new"}`}>Content</label>
        <textarea id={`pk-body-${entry?.id ?? "new"}`} name="body" className="auth-input" rows={entry ? 4 : 5} style={{ width: "100%" }} required defaultValue={entry?.body ?? ""} disabled={isDemoMode} />
      </div>
      <div className="verify-form-submit">
        <button className="btn btn-primary" type="submit" disabled={isDemoMode}>{entry ? "Save" : "Add entry"}</button>
      </div>
    </form>
  );
}

/**
 * Trellis Product Knowledge: the only facts the agent may state. It starts
 * empty on purpose — every feature, price and claim is yours to write.
 */
export default async function ProductPage({ searchParams }: { searchParams: Promise<{ notice?: string; tone?: string }> }) {
  const { notice, tone } = await searchParams;
  const ctx = await getSalesContext();
  const entries = await ctx.repos.sales.product.list({ status: ["active", "draft", "archived"] });
  const histories = new Map(await Promise.all(entries.map(async (e) => [e.id, await ctx.repos.sales.product.history(e.id)] as const)));
  const active = entries.filter((e) => e.status === "active");

  return (
    <div>
      <div className="page-header">
        <h1>Trellis Product Knowledge</h1>
        <p>
          The only facts the AI Sales Agent may state about Trellis. If a feature, price, offer or claim is not here as an
          <strong> active</strong> entry, the agent will not say it — and a check on every draft flags any figure or offer it
          cannot find here. Nothing is filled in for you.
        </p>
      </div>

      <Notice notice={notice} tone={tone} />

      <div className="kpi-grid">
        <KpiTile label="Active entries" value={String(active.length)} />
        <KpiTile label="Sections covered" value={`${new Set(active.map((e) => e.section)).size} / ${PRODUCT_SECTIONS.length}`} />
        <KpiTile label="Pricing entries" value={String(active.filter((e) => e.section === "pricing").length)} />
        <KpiTile label="Approved offers" value={String(active.filter((e) => e.section === "approved_offers").length)} />
      </div>

      {active.length === 0 && (
        <div className="auth-notice" style={{ marginBottom: 16 }}>
          The product knowledge base is empty, so every draft says nothing specific about Trellis and carries a warning.
          Start with <strong>Pricing</strong>, <strong>Product features</strong> and <strong>Product limitations</strong>.
        </div>
      )}

      <div className="panel">
        <h2>Add an entry</h2>
        <EntryForm />
      </div>

      {PRODUCT_SECTIONS.map((section) => {
        const inSection = entries.filter((e) => e.section === section);
        return (
          <div className="panel" key={section}>
            <h2>
              {PRODUCT_SECTION_LABELS[section]} <small>{inSection.filter((e) => e.status === "active").length} active</small>
            </h2>
            <p className="muted" style={{ fontSize: 12.5 }}>{SECTION_HINTS[section]}</p>
            {inSection.length === 0 ? (
              <p className="empty-state">Nothing yet.</p>
            ) : (
              inSection.map((entry) => {
                const history = histories.get(entry.id) ?? [];
                return (
                  <div key={entry.id} id={entry.id} style={{ borderTop: "1px solid var(--hairline)", padding: "12px 0", opacity: entry.status === "archived" ? 0.55 : 1 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                      <strong>{entry.title}</strong>
                      <StatusBadge status={entry.status === "active" ? "active" : entry.status === "draft" ? "pending" : "disabled"} />
                      <span className="muted" style={{ fontSize: 12 }}>
                        v{entry.version} · {entry.updatedBy ?? "—"} · {relativeTime(entry.updatedAt)}
                      </span>
                    </div>
                    <p className="sales-pre" style={{ margin: "6px 0" }}>{entry.body}</p>
                    <details>
                      <summary className="muted" style={{ cursor: "pointer", fontSize: 13 }}>Edit</summary>
                      <EntryForm entry={entry} />
                      <form action={deleteProductEntryAction}>
                        <input type="hidden" name="id" value={entry.id} />
                        <button className="btn btn-small btn-ghost" type="submit" disabled={isDemoMode}>Delete (archive instead if it was once true)</button>
                      </form>
                    </details>
                    {history.length > 0 && (
                      <details>
                        <summary className="muted" style={{ cursor: "pointer", fontSize: 13 }}>History ({history.length} earlier version{history.length === 1 ? "" : "s"})</summary>
                        {history.map((v) => (
                          <div key={v.id} style={{ padding: "6px 0", fontSize: 13 }}>
                            <div className="muted">v{v.version} · replaced {relativeTime(v.changedAt)} by {v.changedBy ?? "—"}</div>
                            <div><strong>{v.title}</strong></div>
                            <div className="sales-pre">{v.body}</div>
                          </div>
                        ))}
                      </details>
                    )}
                  </div>
                );
              })
            )}
          </div>
        );
      })}
    </div>
  );
}
