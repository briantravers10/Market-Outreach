const KNOWN_ACRONYMS = new Set(["crm", "sms"]);

function labelize(value: string): string {
  return value
    .toLowerCase()
    .split("_")
    .map((w) => (KNOWN_ACRONYMS.has(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

export function StatusBadge({ status }: { status: string }) {
  return <span className={`badge badge-${status.toLowerCase()}`}>{labelize(status)}</span>;
}

export function ConfidenceBadge({ level }: { level: "HIGH" | "MEDIUM" | "LOW" }) {
  return <span className={`badge badge-${level.toLowerCase()}`}>{labelize(level)}</span>;
}

export function QualificationBadge({ status }: { status: string }) {
  return <span className={`badge badge-${status.toLowerCase()}`}>{labelize(status)}</span>;
}

export function ScorePill({ score }: { score: number | null }) {
  if (score === null) return <span className="muted">—</span>;
  let color = "#475569";
  let bg = "#eef2f6";
  if (score >= 80) { color = "#15703f"; bg = "#e3f4ea"; }
  else if (score >= 60) { color = "#1d4f91"; bg = "#e3edf9"; }
  else if (score <= 20) { color = "#a8322a"; bg = "#fbe7e5"; }
  return (
    <span className="score-pill" style={{ color, background: bg }}>
      {score}
    </span>
  );
}

export { labelize };
