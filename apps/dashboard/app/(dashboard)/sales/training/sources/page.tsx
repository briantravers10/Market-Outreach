import Link from "next/link";
import { CATEGORY_LABELS } from "@market-outreach/core";
import { KpiTile } from "../../../../../components/KpiTile";
import { LargeUpload } from "../../../../../components/sales/LargeUpload";
import { Notice } from "../../../../../components/sales/Notice";
import { StatusBadge } from "../../../../../components/sales/StatusBadge";
import { isDemoMode } from "../../../../../lib/demo";
import {
  addInstagramAction,
  addNoteAction,
  deleteSourceAction,
  reprocessItemAction,
  retryJobAction,
  runWorkerNowAction,
  setAiLimitsAction,
  setAllowMediaAction,
  setSourceEnabledAction,
  supplyItemTextAction,
  syncSourceAction,
  uploadTrainingFileAction,
} from "../../../../../lib/salesActions";
import { formatMicros, getSalesContext, relativeTime } from "../../../../../lib/salesData";

export const dynamic = "force-dynamic";
// "Process now" runs the worker inside this page's server action.
export const maxDuration = 60;

const KIND_LABELS: Record<string, string> = {
  instagram_account: "Instagram account",
  instagram_post: "Instagram post",
  video_upload: "Video upload",
  web_page: "Web page",
  video_link: "Video link",
  youtube_channel: "YouTube channel",
  teach_message: "Teach message",
  document_upload: "Document",
  image_upload: "Screenshot",
  transcript: "Transcript",
  manual_note: "Notes",
};

const COVERAGE_LABELS: Record<string, string> = {
  unknown: "—",
  caption_only: "caption only",
  caption_and_transcript: "caption + speech",
  transcript: "speech",
  document_text: "document text",
  image_text: "image",
  manual: "typed",
  manual_text: "typed",
  page_text: "page text",
  description_only: "description only",
};

/**
 * Sales Training: where the Training Agent is fed.
 *
 * Every number on this page is read from the database on each load, and every
 * limitation is stated where it applies — what Instagram allows, what is not
 * configured, what an item could not be read for — rather than implied away.
 */
export default async function SalesTrainingPage({ searchParams }: { searchParams: Promise<{ notice?: string; tone?: string }> }) {
  const { notice, tone } = await searchParams;
  const ctx = await getSalesContext();
  const sales = ctx.repos.sales;

  const [ai, sources, needsInput, recent, jobCounts, problemJobs, pendingReview, approved, activity] = await Promise.all([
    ctx.gateway.status(),
    sales.training.listSources(),
    sales.training.listItems({ status: "needs_input", limit: 50 }),
    sales.training.listItems({ limit: 40 }),
    sales.jobs.countByStatus(),
    sales.jobs.list({ status: ["failed", "dead"], limit: 20 }),
    sales.techniques.count({ status: "pending_review" }),
    sales.techniques.count({ status: "approved" }),
    sales.activity.list({ limit: 15 }),
  ]);
  const sourceLabel = new Map(sources.map((s) => [s.id, s.label]));
  const queued = (jobCounts.queued ?? 0) + (jobCounts.running ?? 0);
  const processed = sources.reduce((sum, s) => sum + s.itemsProcessed, 0);
  const storageReason = ctx.fileStore
    ? ctx.fileStore.kind === "local"
      ? "Large uploads need Supabase Storage. Locally, use the form above (files under 4 MB)."
      : null
    : "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to upload videos and files over 4 MB.";

  return (
    <div>
      <div className="page-header">
        <p className="muted" style={{ marginBottom: 4 }}><Link href="/sales/training/library">← Knowledge Library</Link></p>
        <h1>Sources &amp; settings</h1>
        <p>
          The detailed view behind <Link href="/sales/training">Teach your AI</Link>: every training source and item, the
          AI budget, background work and activity. Everything learned lands in <Link href="/sales/training/review">Review</Link>{" "}
          first — nothing is used in a reply until you approve it.
        </p>
      </div>

      <Notice notice={notice} tone={tone} />

      <div className="kpi-grid">
        <KpiTile label="Sources" value={String(sources.length)} note={`${sources.filter((s) => s.enabled).length} enabled`} />
        <KpiTile label="Items learned from" value={String(processed)} />
        <KpiTile label="Waiting for review" value={String(pendingReview)} note={`${approved} approved`} />
        <KpiTile label="Needs your input" value={String(needsInput.length)} />
        <KpiTile label="Queued work" value={String(queued)} note={`${(jobCounts.failed ?? 0) + (jobCounts.dead ?? 0)} failed`} />
      </div>

      <div className="panel">
        <h2>What is connected</h2>
        <div className="field-grid">
          <div className="field-item">
            <div className="field-label">AI model</div>
            <div className="field-value">{ai.llmReady ? <StatusBadge status="connected" /> : <StatusBadge status="needs_connection" />} {ai.llmDescription}</div>
          </div>
          <div className="field-item">
            <div className="field-label">Semantic search</div>
            <div className="field-value">
              {ai.embeddingsReady ? `On (${ai.embeddingModel})` : "Off — searching by words only. Set OPENAI_API_KEY for search by meaning."}
            </div>
          </div>
          <div className="field-item">
            <div className="field-label">Speech-to-text</div>
            <div className="field-value">{ai.transcriptionReady ? "On" : "Off — set OPENAI_API_KEY, or paste transcripts."}</div>
          </div>
          <div className="field-item">
            <div className="field-label">File storage</div>
            <div className="field-value">
              {ctx.fileStore ? (ctx.fileStore.kind === "supabase" ? "Supabase Storage (private bucket)" : "Local disk (development)") : "None — text imports only"}
            </div>
          </div>
          <div className="field-item">
            <div className="field-label">Instagram</div>
            <div className="field-value">
              {ctx.instagramConnected ? "Professional account connected" : "Not connected — accounts wait; single posts work by pasting the caption."}{" "}
              <Link href="/sales/instagram">Details</Link>
            </div>
          </div>
          <div className="field-item">
            <div className="field-label">AI spend this month</div>
            <div className="field-value">
              {formatMicros(ai.spentThisMonthMicros)} of {formatMicros(ai.capMicros)} · {ai.callsLastHour}/{ai.hourlyLimit} calls this hour
            </div>
          </div>
        </div>
        {!ai.canSpend && <p className="auth-notice" style={{ marginTop: 12 }}>{ai.explanation}</p>}
        <form action={setAiLimitsAction} className="spend-form" style={{ marginTop: 14 }}>
          <input type="hidden" name="back" value="/sales/training/sources" />
          <div>
            <label className="field-label" htmlFor="ai-cap">Monthly AI budget ($)</label>
            <input id="ai-cap" name="cap" className="auth-input" inputMode="decimal" defaultValue={(ai.capMicros / 1_000_000).toFixed(2)} disabled={isDemoMode} />
          </div>
          <div>
            <label className="field-label" htmlFor="ai-hourly">Max AI calls per hour</label>
            <input id="ai-hourly" name="hourly" className="auth-input" inputMode="numeric" defaultValue={String(ai.hourlyLimit)} disabled={isDemoMode} />
          </div>
          <div className="spend-form-submit">
            <button className="btn btn-secondary" type="submit" disabled={isDemoMode}>Save limits</button>
          </div>
        </form>
        <p className="muted" style={{ fontSize: 12.5, marginBottom: 0 }}>
          $0 means no paid AI calls at all — the safe default. Work that hits a limit waits in the queue and resumes when
          the budget allows; it is never dropped.
        </p>
      </div>

      <div className="grid-2">
        <div className="panel">
          <h2>Add from Instagram</h2>
          <form action={addInstagramAction}>
<input type="hidden" name="back" value="/sales/training/sources" />
            <label className="field-label" htmlFor="ig-input">Account (@username or profile URL) or a post / Reel URL</label>
            <input id="ig-input" name="input" className="auth-input" style={{ width: "100%" }} placeholder="@salescoach or https://www.instagram.com/reel/…" required disabled={isDemoMode} />
            <label className="field-label" htmlFor="ig-label">Label (optional)</label>
            <input id="ig-label" name="label" className="auth-input" style={{ width: "100%" }} disabled={isDemoMode} />
            <details style={{ marginBottom: 12 }}>
              <summary className="muted" style={{ cursor: "pointer", fontSize: 13 }}>For a single post: paste its caption or transcript</summary>
              <p className="muted" style={{ fontSize: 12.5 }}>
                Instagram does not let apps read another account’s post from its URL. Paste the caption (and what is said
                in the video, if you have it) and it will be learned from straight away.
              </p>
              <textarea name="caption" className="auth-input" rows={3} style={{ width: "100%" }} placeholder="Caption" disabled={isDemoMode} />
              <textarea name="transcript" className="auth-input" rows={4} style={{ width: "100%" }} placeholder="What is said in the video" disabled={isDemoMode} />
            </details>
            <label className="check-row">
              <input type="checkbox" name="allowMedia" disabled={isDemoMode} />
              <span>I have permission to download this account’s videos for transcription (only used when Instagram provides the file).</span>
            </label>
            <button className="btn btn-primary" type="submit" disabled={isDemoMode}>Add</button>
          </form>
        </div>

        <div className="panel">
          <h2>Write it down</h2>
          <form action={addNoteAction}>
<input type="hidden" name="back" value="/sales/training/sources" />
            <label className="field-label" htmlFor="note-title">Title (optional)</label>
            <input id="note-title" name="title" className="auth-input" style={{ width: "100%" }} placeholder="e.g. What worked on the salon call" disabled={isDemoMode} />
            <label className="field-label" htmlFor="note-text">Sales advice, a call transcript, or a technique in your own words</label>
            <textarea id="note-text" name="text" className="auth-input" rows={7} style={{ width: "100%" }} required disabled={isDemoMode} />
            <label className="field-label" htmlFor="note-url">Where it came from (optional URL)</label>
            <input id="note-url" name="url" className="auth-input" style={{ width: "100%" }} disabled={isDemoMode} />
            <button className="btn btn-primary" type="submit" disabled={isDemoMode}>Add notes</button>
          </form>
        </div>
      </div>

      <div className="panel">
        <h2>Upload</h2>
        <p className="muted" style={{ fontSize: 13 }}>
          Videos and audio are transcribed; screenshots and PDFs are read by the model; Word, text and subtitle files are
          read directly. The same file uploaded twice is recognised and not learned from twice.
        </p>
        <form action={uploadTrainingFileAction} className="verify-form">
<input type="hidden" name="back" value="/sales/training/sources" />
          <div>
            <label className="field-label" htmlFor="small-file">File under 4 MB</label>
            <input id="small-file" name="file" type="file" className="auth-input" required disabled={isDemoMode} accept="video/*,audio/*,image/*,.pdf,.docx,.txt,.md,.srt,.vtt" />
          </div>
          <div>
            <label className="field-label" htmlFor="small-title">Title (optional)</label>
            <input id="small-title" name="title" className="auth-input" disabled={isDemoMode} />
          </div>
          <div className="verify-form-wide">
            <label className="field-label" htmlFor="small-transcript">Transcript, if you already have one (skips speech-to-text)</label>
            <textarea id="small-transcript" name="transcript" className="auth-input" rows={2} style={{ width: "100%" }} disabled={isDemoMode} />
          </div>
          <div className="verify-form-submit">
            <button className="btn btn-primary" type="submit" disabled={isDemoMode}>Upload</button>
          </div>
        </form>
        <LargeUpload disabled={isDemoMode || ctx.fileStore?.kind !== "supabase"} reason={storageReason} />
      </div>

      {needsInput.length > 0 && (
        <div className="panel">
          <h2>Needs your input <small>{needsInput.length}</small></h2>
          {needsInput.map((item) => (
            <details key={item.id} style={{ borderTop: "1px solid var(--hairline)", padding: "10px 0" }}>
              <summary style={{ cursor: "pointer" }}>
                <strong>{item.title ?? item.permalink ?? "Item"}</strong>{" "}
                <span className="muted">· {sourceLabel.get(item.sourceId) ?? ""}</span>
                {item.permalink && (
                  <>
                    {" "}· <a href={item.permalink} target="_blank" rel="noreferrer noopener">open</a>
                  </>
                )}
              </summary>
              <p className="muted" style={{ fontSize: 12.5 }}>{item.error}</p>
              <form action={supplyItemTextAction}>
<input type="hidden" name="back" value="/sales/training/sources" />
                <input type="hidden" name="itemId" value={item.id} />
                <textarea name="caption" className="auth-input" rows={2} style={{ width: "100%" }} placeholder="Caption" defaultValue={item.caption ?? ""} disabled={isDemoMode} />
                <textarea name="transcript" className="auth-input" rows={4} style={{ width: "100%" }} placeholder="What is said (transcript)" disabled={isDemoMode} />
                <button className="btn btn-secondary btn-small" type="submit" disabled={isDemoMode}>Learn from this</button>
              </form>
            </details>
          ))}
        </div>
      )}

      <div className="panel">
        <h2>Sources <small>{sources.length}</small></h2>
        {sources.length === 0 ? (
          <p className="empty-state">No sources yet. Add an Instagram account, upload something, or write down advice above.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Status</th>
                  <th>Last checked</th>
                  <th>Found</th>
                  <th>Learned</th>
                  <th>Failed</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {sources.map((source) => (
                  <tr key={source.id} style={source.enabled ? undefined : { opacity: 0.55 }}>
                    <td>
                      <div>
                        {source.url ? <a href={source.url} target="_blank" rel="noreferrer noopener">{source.label}</a> : source.label}
                      </div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {KIND_LABELS[source.kind] ?? source.kind}
                        {source.kind === "instagram_account" && (source.allowMediaDownload ? " · may download media" : " · captions only")}
                      </div>
                      {source.lastError && <div className="muted" style={{ fontSize: 12, color: "var(--danger, #e08a8a)" }}>{source.lastError}</div>}
                    </td>
                    <td><StatusBadge status={source.enabled ? source.status : "disabled"} /></td>
                    <td className="muted">{relativeTime(source.lastCheckedAt)}</td>
                    <td className="mono">{source.itemsFound}</td>
                    <td className="mono">{source.itemsProcessed}</td>
                    <td className="mono">{source.itemsFailed}</td>
                    <td>
                      <div className="btn-row" style={{ flexWrap: "wrap" }}>
                        {source.kind === "instagram_account" && (
                          <form action={syncSourceAction}>
<input type="hidden" name="back" value="/sales/training/sources" />
                            <input type="hidden" name="sourceId" value={source.id} />
                            <button className="btn btn-small" type="submit" disabled={isDemoMode || !source.enabled}>Sync now</button>
                          </form>
                        )}
                        <form action={setSourceEnabledAction}>
<input type="hidden" name="back" value="/sales/training/sources" />
                          <input type="hidden" name="sourceId" value={source.id} />
                          <input type="hidden" name="enabled" value={source.enabled ? "0" : "1"} />
                          <button className="btn btn-small" type="submit" disabled={isDemoMode}>{source.enabled ? "Disable" : "Enable"}</button>
                        </form>
                        {source.kind === "instagram_account" && (
                          <form action={setAllowMediaAction}>
<input type="hidden" name="back" value="/sales/training/sources" />
                            <input type="hidden" name="sourceId" value={source.id} />
                            <input type="hidden" name="allow" value={source.allowMediaDownload ? "0" : "1"} />
                            <button className="btn btn-small" type="submit" disabled={isDemoMode}>
                              {source.allowMediaDownload ? "Captions only" : "Allow media"}
                            </button>
                          </form>
                        )}
                        <form action={deleteSourceAction}>
<input type="hidden" name="back" value="/sales/training/sources" />
                          <input type="hidden" name="sourceId" value={source.id} />
                          <button className="btn btn-small btn-ghost" type="submit" disabled={isDemoMode}>Remove</button>
                        </form>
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
        <h2>Recent items</h2>
        {recent.length === 0 ? (
          <p className="empty-state">Nothing imported yet.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Status</th>
                  <th>Read from</th>
                  <th>Techniques</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {recent.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <div>{item.permalink ? <a href={item.permalink} target="_blank" rel="noreferrer noopener">{item.title ?? item.permalink}</a> : item.title ?? item.kind}</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {sourceLabel.get(item.sourceId) ?? ""} · {relativeTime(item.updatedAt)}
                      </div>
                      {item.error && <div className="muted" style={{ fontSize: 12 }}>{item.error}</div>}
                    </td>
                    <td><StatusBadge status={item.status} /></td>
                    <td className="muted">{COVERAGE_LABELS[item.coverage] ?? item.coverage}</td>
                    <td className="mono">{item.techniquesCreated}</td>
                    <td>
                      {(item.status === "failed" || item.status === "skipped" || item.status === "processed") && (
                        <form action={reprocessItemAction}>
<input type="hidden" name="back" value="/sales/training/sources" />
                          <input type="hidden" name="itemId" value={item.id} />
                          <button className="btn btn-small" type="submit" disabled={isDemoMode}>Process again</button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="grid-2">
        <div className="panel">
          <h2>Background work</h2>
          <p className="muted" style={{ fontSize: 13 }}>
            Imports are processed by a background worker that runs every few minutes, and Instagram accounts are checked
            once a day. {Object.entries(jobCounts).map(([status, count]) => `${count} ${status}`).join(" · ") || "No jobs yet."}
          </p>
          <form action={runWorkerNowAction}>
            <input type="hidden" name="back" value="/sales/training/sources" />
            <button className="btn btn-secondary" type="submit" disabled={isDemoMode}>Process now</button>
          </form>
          {problemJobs.length > 0 && (
            <ul style={{ paddingLeft: 18, marginBottom: 0 }}>
              {problemJobs.map((job) => (
                <li key={job.id} style={{ marginTop: 8, fontSize: 13 }}>
                  <StatusBadge status={job.status} /> {job.kind.replace(/_/g, " ")} — {job.lastError ?? "no detail"} ({job.attempts}/{job.maxAttempts} attempts)
                  <form action={retryJobAction} style={{ display: "inline", marginLeft: 8 }}>
<input type="hidden" name="back" value="/sales/training/sources" />
                    <input type="hidden" name="jobId" value={job.id} />
                    <button className="btn btn-small" type="submit" disabled={isDemoMode}>Retry</button>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="panel">
          <h2>Activity</h2>
          {activity.length === 0 ? (
            <p className="empty-state">Nothing yet.</p>
          ) : (
            <div className="timeline">
              {activity.map((entry) => (
                <div key={entry.id} className={`timeline-row ${entry.level === "error" ? "timeline-row-error" : ""}`}>
                  <span className="timeline-time">{relativeTime(entry.createdAt)}</span>
                  <span className="timeline-body">
                    <span className="timeline-actor">{entry.actor.replace(/_/g, " ")}</span> {entry.detail}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <p className="muted" style={{ fontSize: 12 }}>
        Categories the agent sorts techniques into: {Object.values(CATEGORY_LABELS).join(", ")}.
      </p>
    </div>
  );
}
