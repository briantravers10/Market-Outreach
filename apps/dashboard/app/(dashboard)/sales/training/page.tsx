import Link from "next/link";
import type { TeachSubmission, TrainingItem } from "@market-outreach/core";
import { Notice } from "../../../../components/sales/Notice";
import { StatusBadge } from "../../../../components/sales/StatusBadge";
import { TeachComposer } from "../../../../components/sales/TeachComposer";
import { TeachNav } from "../../../../components/sales/TeachNav";
import { isDemoMode } from "../../../../lib/demo";
import { retrySubmissionAction, runWorkerNowAction, supplyItemTextAction } from "../../../../lib/salesActions";
import { getSalesContext, relativeTime } from "../../../../lib/salesData";

export const dynamic = "force-dynamic";
// "Process now" runs the worker inside this page's server action.
export const maxDuration = 60;

const STATUS_TEXT: Record<TeachSubmission["status"], string> = {
  processing: "Learning",
  needs_attention: "Needs you",
  done: "Done",
};

function Progress({ s }: { s: TeachSubmission }) {
  const finished = s.itemsProcessed + s.itemsSkipped + s.itemsFailed + s.itemsNeedInput;
  const pct = s.itemsDiscovered > 0 ? Math.round((finished / s.itemsDiscovered) * 100) : s.status === "processing" ? 0 : 100;
  return (
    <div className="teach-progress" aria-label={`${finished} of ${s.itemsDiscovered} items finished`}>
      <div className="teach-progress-bar">
        <span style={{ width: `${pct}%` }} />
      </div>
      <dl className="teach-counts">
        <div><dt>Found</dt><dd>{s.itemsDiscovered}{s.discoveriesPending > 0 ? "+" : ""}</dd></div>
        <div><dt>Learned</dt><dd>{s.itemsProcessed}</dd></div>
        <div><dt>Skipped</dt><dd>{s.itemsSkipped}</dd></div>
        <div><dt>Need you</dt><dd>{s.itemsNeedInput}</dd></div>
        <div><dt>Failed</dt><dd>{s.itemsFailed}</dd></div>
        <div><dt>Lessons</dt><dd>{s.lessonsCreated}</dd></div>
      </dl>
    </div>
  );
}

function NeedsInput({ item }: { item: TrainingItem }) {
  return (
    <details className="teach-needs">
      <summary>
        <span className="teach-needs-title">{item.title ?? item.permalink ?? "An item"}</span>
        <span className="teach-needs-action">Add the text</span>
      </summary>
      <p className="teach-needs-why">{item.error}</p>
      {item.permalink && (
        <p className="teach-needs-link">
          <a href={item.permalink} target="_blank" rel="noreferrer noopener">Open the original</a>
        </p>
      )}
      <form action={supplyItemTextAction}>
        <input type="hidden" name="itemId" value={item.id} />
        <input type="hidden" name="back" value="/sales/training" />
        <label className="sr-only" htmlFor={`t-${item.id}`}>Transcript or text</label>
        <textarea id={`t-${item.id}`} name="transcript" className="auth-input" rows={4} placeholder="Paste the transcript, caption or article text" required disabled={isDemoMode} />
        <button className="btn btn-secondary btn-small" type="submit" disabled={isDemoMode}>Learn from this</button>
      </form>
    </details>
  );
}

/**
 * Teach your AI: one box for anything — links, files, scripts, email threads,
 * or the owner's own thoughts. Below it, what happened to each thing sent.
 */
export default async function TeachPage({ searchParams }: { searchParams: Promise<{ notice?: string; tone?: string }> }) {
  const { notice, tone } = await searchParams;
  const ctx = await getSalesContext();
  const sales = ctx.repos.sales;
  const [ai, submissions, pending, jobCounts] = await Promise.all([
    ctx.gateway.status(),
    sales.submissions.list(15),
    sales.techniques.count({ status: "pending_review" }),
    sales.jobs.countByStatus(),
  ]);
  const needsInput = new Map<string, TrainingItem[]>();
  await Promise.all(
    submissions
      .filter((s) => s.itemsNeedInput > 0)
      .map(async (s) => needsInput.set(s.id, await sales.training.listItems({ submissionId: s.id, status: "needs_input", limit: 20 })))
  );
  const queued = (jobCounts.queued ?? 0) + (jobCounts.running ?? 0);
  const largeUploads = ctx.fileStore?.kind === "supabase";

  return (
    <div className="teach-page">
      <div className="page-header teach-header">
        <h1>Teach your AI</h1>
        <p>Send anything that shows how you sell. It is turned into lessons you review — nothing is used in a reply until you approve it.</p>
      </div>
      <TeachNav active="teach" pending={pending} />
      <Notice notice={notice} tone={tone} />

      <TeachComposer
        disabled={isDemoMode}
        disabledReason={isDemoMode ? "Read-only demo" : null}
        largeUploads={largeUploads}
      />

      <ul className="teach-accepts" aria-label="What you can send">
        <li>Instagram Reels &amp; accounts</li>
        <li>YouTube &amp; TikTok links</li>
        <li>Articles &amp; websites</li>
        <li>Videos &amp; screenshots</li>
        <li>Documents &amp; scripts</li>
        <li>Email conversations</li>
        <li>Your own thoughts</li>
      </ul>

      {(!ai.llmReady || !ai.canSpend) && (
        <p className="auth-notice teach-status">
          {!ai.llmReady ? `${ai.llmDescription.replace(/\.$/, "")}. What you send is saved and will be learned from once a model is connected.` : ai.explanation}{" "}
          <Link href="/sales/training/sources">Settings</Link>
        </p>
      )}

      <section className="teach-history">
        <div className="teach-history-head">
          <h2>What you have sent</h2>
          {queued > 0 && (
            <form action={runWorkerNowAction}>
              <input type="hidden" name="back" value="/sales/training" />
              <button className="btn btn-ghost btn-small" type="submit" disabled={isDemoMode}>
                {queued} waiting · process now
              </button>
            </form>
          )}
        </div>
        {submissions.length === 0 ? (
          <p className="empty-state">Nothing yet. Paste a link to a sales video you like, or write down how you handle “it’s too expensive”.</p>
        ) : (
          submissions.map((s) => (
            <article key={s.id} className={`teach-sub teach-sub-${s.status}`}>
              <header className="teach-sub-head">
                <p className="teach-sub-message">{s.message.trim() ? s.message.slice(0, 220) + (s.message.length > 220 ? "…" : "") : s.attachments.map((a) => a.name).join(", ") || "Attachment"}</p>
                <span className="teach-sub-when">
                  <span className={`teach-pill teach-pill-${s.status}`}>{STATUS_TEXT[s.status]}</span> {relativeTime(s.createdAt)}
                </span>
              </header>
              {s.recognised.length > 0 && (
                <ul className="teach-lines">
                  {s.recognised.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
              {s.problems.length > 0 && (
                <ul className="teach-lines teach-problems">
                  {s.problems.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
              {(s.itemsDiscovered > 0 || s.discoveriesPending > 0) && <Progress s={s} />}
              {(needsInput.get(s.id) ?? []).map((item) => (
                <NeedsInput key={item.id} item={item} />
              ))}
              <footer className="teach-sub-actions">
                {s.lessonsCreated > 0 && (
                  <Link className="btn btn-primary btn-small" href={`/sales/training/review?submission=${s.id}`}>
                    Review lessons
                  </Link>
                )}
                {s.itemsFailed > 0 && (
                  <form action={retrySubmissionAction}>
                    <input type="hidden" name="submissionId" value={s.id} />
                    <button className="btn btn-secondary btn-small" type="submit" disabled={isDemoMode}>Retry failed</button>
                  </form>
                )}
                {s.status === "processing" && s.itemsDiscovered > 0 && <StatusBadge status="running" />}
              </footer>
            </article>
          ))
        )}
      </section>
    </div>
  );
}
