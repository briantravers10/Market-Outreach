const TONE: Record<string, string> = {
  processed: "complete", approved: "complete", active: "complete", connected: "complete", succeeded: "complete", sent: "complete",
  queued: "running", running: "running", transcribing: "running", extracting: "running", pending: "running", sending: "running",
  needs_input: "paused", needs_connection: "paused", pending_review: "paused", awaiting_approval: "paused",
  failed: "failed", dead: "failed", error: "failed", rejected: "failed", send_failed: "failed",
  skipped: "draft", disabled: "draft", manual_only: "draft", cancelled: "draft", disconnected: "draft", superseded: "draft",
};

const LABEL: Record<string, string> = {
  needs_input: "needs your input",
  needs_connection: "needs connection",
  pending_review: "pending review",
  manual_only: "manual",
  awaiting_approval: "awaiting approval",
  send_failed: "send failed",
};

/** Maps a sales status onto the dashboard's existing badge colours. */
export function StatusBadge({ status }: { status: string }) {
  return <span className={`badge badge-${TONE[status] ?? "draft"}`}>{LABEL[status] ?? status.replace(/_/g, " ")}</span>;
}
