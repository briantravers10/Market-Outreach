import Link from "next/link";
import { CATEGORY_LABELS, TECHNIQUE_CATEGORIES, type SalesTechnique, type TechniqueCategory, type TechniqueStatus } from "@market-outreach/core";
import { LessonCard } from "../../../../../components/sales/LessonCard";
import { Notice } from "../../../../../components/sales/Notice";
import { TeachNav } from "../../../../../components/sales/TeachNav";
import { TechniqueForm } from "../../../../../components/sales/TechniqueForm";
import { isDemoMode } from "../../../../../lib/demo";
import { createTechniqueAction } from "../../../../../lib/salesActions";
import { getSalesContext, relativeTime } from "../../../../../lib/salesData";

export const dynamic = "force-dynamic";

const VIEWS: Array<{ value: string; label: string; statuses: TechniqueStatus[] }> = [
  { value: "active", label: "Active", statuses: ["approved"] },
  { value: "disabled", label: "Disabled", statuses: ["disabled"] },
  { value: "rejected", label: "Rejected", statuses: ["rejected"] },
  { value: "all", label: "All", statuses: ["approved", "disabled", "rejected", "pending_review"] },
];

function words(t: SalesTechnique): Set<string> {
  return new Set(
    `${t.name} ${t.recommendedResponse}`
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 3)
  );
}

/** Approved lessons that say nearly the same thing, by wording overlap. */
function similarPairs(lessons: SalesTechnique[]): Array<[SalesTechnique, SalesTechnique]> {
  const sets = lessons.map((l) => ({ l, w: words(l) }));
  const pairs: Array<[SalesTechnique, SalesTechnique]> = [];
  for (let i = 0; i < sets.length && pairs.length < 10; i++) {
    for (let j = i + 1; j < sets.length && pairs.length < 10; j++) {
      const a = sets[i].w;
      const b = sets[j].w;
      if (a.size < 3 || b.size < 3) continue;
      let shared = 0;
      for (const w of a) if (b.has(w)) shared += 1;
      if (shared / (a.size + b.size - shared) >= 0.55) pairs.push([sets[i].l, sets[j].l]);
    }
  }
  return pairs;
}

/**
 * The Knowledge Library: everything the AI may use (and everything it may
 * not), with sources, search, disable/enable, edits with full revision
 * history, and the places where knowledge overlaps or contradicts itself.
 */
export default async function LibraryPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; view?: string; category?: string; notice?: string; tone?: string }>;
}) {
  const params = await searchParams;
  const ctx = await getSalesContext();
  const sales = ctx.repos.sales;
  const q = (params.q ?? "").trim().slice(0, 300);
  const view = VIEWS.find((v) => v.value === params.view) ?? VIEWS[0];
  const category = (TECHNIQUE_CATEGORIES as readonly string[]).includes(params.category ?? "") ? (params.category as TechniqueCategory) : undefined;

  const [pending, approvedCount, disabledCount, approvedAll, submissions, activity] = await Promise.all([
    sales.techniques.count({ status: "pending_review" }),
    sales.techniques.count({ status: "approved" }),
    sales.techniques.count({ status: "disabled" }),
    sales.techniques.list({ status: "approved", limit: 500 }),
    sales.submissions.list(8),
    sales.activity.list({ limit: 40 }),
  ]);

  let lessons: SalesTechnique[];
  let searchMode: string | null = null;
  if (q) {
    // Searches run on submit only. With embeddings on, each one embeds the
    // query (a tiny cost, counted against the AI budget).
    const found = await ctx.kb.search(q, { category, limit: 60, useEmbeddings: ctx.gateway.hasEmbeddings });
    searchMode = found.mode;
    lessons = found.results.map((r) => r.item).filter((t) => view.statuses.includes(t.status));
  } else {
    lessons = await sales.techniques.list({ status: view.statuses, category, limit: 200 });
  }

  const byId = new Map(approvedAll.map((t) => [t.id, t]));
  const flagged = approvedAll.filter((t) => (t.relation === "conflicts" || t.relation === "duplicate") && t.relatedTechniqueId && byId.has(t.relatedTechniqueId));
  const conflicts = flagged.filter((t) => t.relation === "conflicts");
  const flaggedDupes = flagged.filter((t) => t.relation === "duplicate");
  const similar = similarPairs(approvedAll).filter(([a, b]) => !flaggedDupes.some((d) => (d.id === a.id && d.relatedTechniqueId === b.id) || (d.id === b.id && d.relatedTechniqueId === a.id)));
  const history = activity.filter((a) => a.subjectType === "technique" || a.subjectType === "submission").slice(0, 15);

  return (
    <div className="teach-page">
      <div className="page-header teach-header">
        <h1>Knowledge Library</h1>
        <p>
          Everything your AI knows. Active lessons guide replies; disabled ones are kept but never used. {approvedCount} active · {disabledCount} disabled.
        </p>
      </div>
      <TeachNav active="library" pending={pending} />
      <Notice notice={params.notice} tone={params.tone} />

      <form className="library-search" method="get" role="search">
        <label className="sr-only" htmlFor="lib-q">Search</label>
        <input id="lib-q" name="q" defaultValue={q} placeholder="Search — e.g. too expensive, already use Square" className="auth-input" />
        <label className="sr-only" htmlFor="lib-view">Show</label>
        <select id="lib-view" name="view" defaultValue={view.value} className="auth-input">
          {VIEWS.map((v) => (
            <option key={v.value} value={v.value}>{v.label}</option>
          ))}
        </select>
        <label className="sr-only" htmlFor="lib-cat">Category</label>
        <select id="lib-cat" name="category" defaultValue={category ?? ""} className="auth-input">
          <option value="">All topics</option>
          {TECHNIQUE_CATEGORIES.map((c) => (
            <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
          ))}
        </select>
        <button className="btn btn-secondary" type="submit">Search</button>
      </form>
      {searchMode === "lexical" && (
        <p className="muted library-note">Matched by wording only — search by meaning needs OPENAI_API_KEY.</p>
      )}

      {(conflicts.length > 0 || flaggedDupes.length > 0 || similar.length > 0) && !q && (
        <section className="library-attention">
          <h2>Worth a look</h2>
          {conflicts.map((t) => (
            <p key={t.id} className="library-pair library-conflict">
              <strong>Conflict:</strong> <Link href={`/sales/knowledge/${t.id}`}>{t.name}</Link> vs{" "}
              <Link href={`/sales/knowledge/${t.relatedTechniqueId}`}>{byId.get(t.relatedTechniqueId!)?.name}</Link>
              {t.relationNote ? ` — ${t.relationNote}` : ""}
            </p>
          ))}
          {flaggedDupes.map((t) => (
            <p key={t.id} className="library-pair">
              <strong>Duplicate:</strong> <Link href={`/sales/knowledge/${t.id}`}>{t.name}</Link> repeats{" "}
              <Link href={`/sales/knowledge/${t.relatedTechniqueId}`}>{byId.get(t.relatedTechniqueId!)?.name}</Link>. Disable one of them.
            </p>
          ))}
          {similar.map(([a, b]) => (
            <p key={`${a.id}-${b.id}`} className="library-pair">
              <strong>Very similar:</strong> <Link href={`/sales/knowledge/${a.id}`}>{a.name}</Link> and <Link href={`/sales/knowledge/${b.id}`}>{b.name}</Link>
            </p>
          ))}
        </section>
      )}

      {lessons.length === 0 ? (
        <p className="empty-state">
          {q || category || view.value !== "active" ? "Nothing matches." : <>No active lessons yet. Approve some in <Link href="/sales/training/review">Review</Link>.</>}
        </p>
      ) : (
        <div className="lesson-list lesson-list-compact">
          {lessons.map((lesson) => (
            <LessonCard key={lesson.id} lesson={lesson} related={lesson.relatedTechniqueId ? byId.get(lesson.relatedTechniqueId) ?? null : null} mode="library" back="/sales/training/library" disabled={isDemoMode} />
          ))}
        </div>
      )}

      <div className="library-foot">
        <details className="library-panel">
          <summary>Training history</summary>
          {submissions.length === 0 && history.length === 0 ? (
            <p className="empty-state">Nothing yet.</p>
          ) : (
            <div className="timeline">
              {history.map((entry) => (
                <div key={entry.id} className={`timeline-row ${entry.level === "error" ? "timeline-row-error" : ""}`}>
                  <span className="timeline-time">{relativeTime(entry.createdAt)}</span>
                  <span className="timeline-body">
                    {entry.subjectType === "technique" && entry.subjectId ? <Link href={`/sales/knowledge/${entry.subjectId}`}>{entry.detail}</Link> : entry.detail}
                  </span>
                </div>
              ))}
            </div>
          )}
          <p className="muted library-note">Each lesson’s previous versions are on its own page (Edit · history).</p>
        </details>

        <details className="library-panel">
          <summary>Write a lesson yourself</summary>
          <p className="muted library-note">Lessons you write are active immediately.</p>
          <TechniqueForm action={createTechniqueAction} submitLabel="Add lesson" disabled={isDemoMode} />
        </details>

        <details className="library-panel">
          <summary>Sources, AI budget &amp; settings</summary>
          <ul className="library-links">
            <li><Link href="/sales/training/sources">Training sources, items, AI budget and background work</Link></li>
            <li><Link href="/sales/instagram">Instagram connection</Link></li>
            <li><Link href="/sales/product">Trellis product knowledge</Link> — the facts every lesson is adapted to</li>
          </ul>
        </details>
      </div>
    </div>
  );
}
