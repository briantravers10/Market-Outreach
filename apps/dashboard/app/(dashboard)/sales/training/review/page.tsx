import Link from "next/link";
import type { SalesTechnique } from "@market-outreach/core";
import { LessonCard } from "../../../../../components/sales/LessonCard";
import { Notice } from "../../../../../components/sales/Notice";
import { TeachNav } from "../../../../../components/sales/TeachNav";
import { isDemoMode } from "../../../../../lib/demo";
import { approveAllLessonsAction } from "../../../../../lib/salesActions";
import { getSalesContext } from "../../../../../lib/salesData";

export const dynamic = "force-dynamic";
// "Request changes" asks the model to revise a lesson inside the action.
export const maxDuration = 60;

/**
 * Review: every lesson the AI proposes, waiting for the owner. Approve,
 * reject, or say what to change in plain words and get a revised version.
 */
export default async function ReviewPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string; tone?: string; submission?: string; focus?: string }>;
}) {
  const params = await searchParams;
  const ctx = await getSalesContext();
  const sales = ctx.repos.sales;
  const submissionId = params.submission && /^[\w-]{1,64}$/.test(params.submission) ? params.submission : undefined;

  const [allPending, lessons] = await Promise.all([
    sales.techniques.count({ status: "pending_review" }),
    sales.techniques.list({ status: "pending_review", submissionId, limit: 100 }),
  ]);
  const relatedIds = [...new Set(lessons.map((l) => l.relatedTechniqueId).filter((id): id is string => Boolean(id)))];
  const related = new Map<string, SalesTechnique>();
  await Promise.all(relatedIds.map(async (id) => {
    const t = await sales.techniques.get(id);
    if (t) related.set(id, t);
  }));
  const lastChange = new Map<string, string>();
  await Promise.all(
    lessons
      .filter((l) => l.revision > 1)
      .map(async (l) => {
        const latest = (await ctx.kb.history(l.id))[0];
        if (latest?.changeKind === "ai_revision" && latest.note) lastChange.set(l.id, latest.note);
      })
  );
  const flagged = lessons.filter((l) => l.relation === "duplicate" || l.relation === "conflicts").length;
  const back = submissionId ? `/sales/training/review?submission=${submissionId}` : "/sales/training/review";

  return (
    <div className="teach-page">
      <div className="page-header teach-header">
        <h1>Review</h1>
        <p>Lessons your AI has learned and wants to use. Approve what sounds like you; tell it what to change if it nearly does.</p>
      </div>
      <TeachNav active="review" pending={allPending} />
      <Notice notice={params.notice} tone={params.tone} />

      {lessons.length > 0 && (
        <div className="review-bar">
          <p>
            {lessons.length} lesson{lessons.length === 1 ? "" : "s"} waiting
            {submissionId ? (
              <>
                {" "}from one submission · <Link href="/sales/training/review">show all</Link>
              </>
            ) : null}
            {flagged > 0 && <span className="muted"> · {flagged} flagged as duplicate or conflict (not included in Approve all)</span>}
          </p>
          <form action={approveAllLessonsAction}>
            <input type="hidden" name="back" value={back.split("?")[0]} />
            {submissionId && <input type="hidden" name="submissionId" value={submissionId} />}
            <button className="btn btn-primary" type="submit" disabled={isDemoMode || lessons.length === flagged}>
              Approve all{flagged > 0 ? ` ${lessons.length - flagged}` : ""}
            </button>
          </form>
        </div>
      )}

      {lessons.length === 0 ? (
        <p className="empty-state">
          Nothing to review. <Link href="/sales/training">Teach your AI</Link> something, and the lessons it learns will appear here.
        </p>
      ) : (
        <div className="lesson-list">
          {lessons.map((lesson) => (
            <LessonCard
              key={lesson.id}
              lesson={lesson}
              related={lesson.relatedTechniqueId ? related.get(lesson.relatedTechniqueId) : null}
              mode="review"
              back={back.split("?")[0]}
              disabled={isDemoMode}
              lastChange={lastChange.get(lesson.id) ?? null}
              focused={params.focus === lesson.id}
            />
          ))}
        </div>
      )}
    </div>
  );
}
