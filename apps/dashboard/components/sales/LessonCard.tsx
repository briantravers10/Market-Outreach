import Link from "next/link";
import { CATEGORY_LABELS, type SalesTechnique } from "@market-outreach/core";
import { approveLessonAction, rejectLessonAction, requestLessonChangesAction, setLessonActiveAction } from "../../lib/salesActions";
import { StatusBadge } from "./StatusBadge";

const RELATION_TEXT: Record<string, string> = {
  duplicate: "Looks like a duplicate",
  refines: "Builds on an approved lesson",
  conflicts: "Conflicts with approved knowledge",
};

function originText(t: SalesTechnique): string {
  if (t.origin === "manual") return "Written by you";
  if (t.origin === "learned_from_edit") return t.sourceLabel ?? "Learned from your edit";
  if (t.origin === "proposed") return t.sourceLabel ?? "Suggested from your results";
  return t.sourceLabel ?? "Training material";
}

/**
 * One lesson, as the owner reviews it: what was learned, why it works, the
 * example exchange, when it will be used, and exactly where it came from.
 */
export function LessonCard({
  lesson,
  related,
  mode,
  back,
  disabled,
  lastChange,
  focused,
}: {
  lesson: SalesTechnique;
  related?: SalesTechnique | null;
  mode: "review" | "library";
  back: string;
  disabled: boolean;
  /** The note on the latest AI revision, shown so the owner sees what changed. */
  lastChange?: string | null;
  focused?: boolean;
}) {
  const t = lesson;
  const flagged = t.relation !== "new" && RELATION_TEXT[t.relation];
  return (
    <article className={`lesson-card${flagged ? ` lesson-${t.relation}` : ""}`} id={`lesson-${t.id}`}>
      <header className="lesson-head">
        <div>
          <h3 className="lesson-title">{mode === "library" ? <Link href={`/sales/knowledge/${t.id}`}>{t.name}</Link> : t.name}</h3>
          <div className="lesson-meta">
            <span>{CATEGORY_LABELS[t.category]}</span>
            {mode === "library" && <StatusBadge status={t.status === "approved" ? "active" : t.status} />}
            {t.revision > 1 && <span>revision {t.revision}</span>}
            {t.channels.length > 0 && <span>{t.channels.map((c) => (c === "sms" ? "text" : "email")).join(" + ")}</span>}
            {mode === "library" && t.timesUsed > 0 && <span>used {t.timesUsed}×</span>}
          </div>
        </div>
      </header>

      {flagged && (
        <p className="lesson-flag">
          <strong>{RELATION_TEXT[t.relation]}</strong>
          {related ? (
            <>
              {" "}— <Link href={`/sales/knowledge/${related.id}`}>{related.name}</Link>
            </>
          ) : null}
          {t.relationNote ? `. ${t.relationNote}` : "."}
        </p>
      )}
      {lastChange && <p className="lesson-change">{lastChange}</p>}

      {t.explanation && (
        <section className="lesson-section">
          <h4>What it learned</h4>
          <p>{t.explanation}</p>
        </section>
      )}
      {t.whyItWorks && (
        <section className="lesson-section">
          <h4>Why it works</h4>
          <p>{t.whyItWorks}</p>
        </section>
      )}
      {(t.exampleObjection || t.recommendedResponse) && (
        <section className="lesson-section lesson-exchange">
          {t.exampleObjection && (
            <div className="lesson-bubble lesson-bubble-in">
              <span className="lesson-bubble-label">Customer</span>
              {t.exampleObjection}
            </div>
          )}
          {t.recommendedResponse && (
            <div className="lesson-bubble lesson-bubble-out">
              <span className="lesson-bubble-label">Your AI</span>
              {t.recommendedResponse}
            </div>
          )}
        </section>
      )}
      {(t.whenToUse || t.whenNotToUse) && (
        <section className="lesson-section lesson-when">
          {t.whenToUse && (
            <div>
              <h4>Used when</h4>
              <p>{t.whenToUse}</p>
            </div>
          )}
          {t.whenNotToUse && (
            <div>
              <h4>Not used when</h4>
              <p>{t.whenNotToUse}</p>
            </div>
          )}
        </section>
      )}
      <section className="lesson-section lesson-source">
        <h4>Source</h4>
        <p>
          {t.sourceUrl ? (
            <a href={t.sourceUrl} target="_blank" rel="noreferrer noopener">{originText(t)}</a>
          ) : (
            originText(t)
          )}
          {t.sourceExcerpt && <q className="lesson-quote">{t.sourceExcerpt}</q>}
        </p>
      </section>

      {mode === "review" ? (
        <footer className="lesson-actions">
          <form action={approveLessonAction}>
            <input type="hidden" name="id" value={t.id} />
            <input type="hidden" name="back" value={back} />
            <button className="btn btn-primary" type="submit" disabled={disabled}>Approve</button>
          </form>
          <form action={rejectLessonAction}>
            <input type="hidden" name="id" value={t.id} />
            <input type="hidden" name="back" value={back} />
            <button className="btn btn-secondary" type="submit" disabled={disabled}>Reject</button>
          </form>
          <details className="lesson-feedback" open={focused}>
            <summary className="btn btn-ghost">Request changes</summary>
            <form action={requestLessonChangesAction}>
              <input type="hidden" name="id" value={t.id} />
              <input type="hidden" name="back" value={back} />
              <label className="sr-only" htmlFor={`fb-${t.id}`}>What should change?</label>
              <textarea id={`fb-${t.id}`} name="feedback" className="auth-input" rows={2} required placeholder="e.g. Make this less pushy, and shorter for texts" disabled={disabled} />
              <button className="btn btn-secondary btn-small" type="submit" disabled={disabled}>Revise it</button>
            </form>
          </details>
        </footer>
      ) : (
        <footer className="lesson-actions">
          {t.status === "approved" || t.status === "disabled" ? (
            <form action={setLessonActiveAction}>
              <input type="hidden" name="id" value={t.id} />
              <input type="hidden" name="active" value={t.status === "approved" ? "0" : "1"} />
              <input type="hidden" name="back" value={back} />
              <button className="btn btn-secondary btn-small" type="submit" disabled={disabled}>{t.status === "approved" ? "Disable" : "Enable"}</button>
            </form>
          ) : null}
          <Link className="btn btn-ghost btn-small" href={`/sales/knowledge/${t.id}`}>Edit · history</Link>
        </footer>
      )}
    </article>
  );
}
