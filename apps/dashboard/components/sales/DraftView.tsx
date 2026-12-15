import Link from "next/link";
import { CATEGORY_LABELS, OBJECTION_LABELS, PRODUCT_SECTION_LABELS, type ObjectionType, type SalesDraft } from "@market-outreach/core";
import { StatusBadge } from "./StatusBadge";

const NEXT_ACTION_LABELS: Record<string, string> = {
  send_reply: "Send the reply",
  book_demo: "Book a demo",
  send_information: "Send information",
  follow_up_later: "Follow up later",
  close_politely: "Close politely",
  hand_to_owner: "Handle personally",
  no_reply: "No reply",
};

function nextAction(value: string | null): string {
  if (!value) return "—";
  const [kind, ...rest] = value.split(": ");
  return `${NEXT_ACTION_LABELS[kind] ?? kind}${rest.length ? ` — ${rest.join(": ")}` : ""}`;
}

/**
 * Everything the owner needs to judge a draft: what the customer said, what
 * the agent made of it, the reply, and exactly which techniques and facts it
 * drew on (with where each technique came from). Warnings come first.
 */
export function DraftView({ draft, showInbound = true }: { draft: SalesDraft; showInbound?: boolean }) {
  return (
    <div>
      {draft.warnings.length > 0 && (
        <div className="auth-notice auth-notice-error" style={{ marginBottom: 12 }}>
          <strong>Check before sending:</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {draft.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {showInbound && draft.context.inboundBody && (
        <div style={{ marginBottom: 14 }}>
          <div className="field-label">
            They wrote{draft.context.inboundSubject ? ` — “${draft.context.inboundSubject}”` : ""}
          </div>
          <blockquote className="sales-pre" style={{ borderLeft: "3px solid var(--hairline-strong)", paddingLeft: 12, margin: "6px 0 0" }}>
            {draft.context.inboundBody}
          </blockquote>
        </div>
      )}

      <div className="field-grid" style={{ marginBottom: 14 }}>
        <div className="field-item">
          <div className="field-label">Intent</div>
          <div className="field-value">{(draft.intent ?? "—").replace(/_/g, " ")} · {draft.sentiment ?? "—"} · interest {draft.context.interestLevel ?? "—"}</div>
        </div>
        <div className="field-item">
          <div className="field-label">Objections</div>
          <div className="field-value">
            {draft.objections.length === 0
              ? "None raised"
              : draft.objections.map((o) => {
                  const [type, ...quote] = o.split(": ");
                  return (
                    <div key={o}>
                      <strong>{OBJECTION_LABELS[type as ObjectionType] ?? type}</strong> <span className="muted">“{quote.join(": ")}”</span>
                    </div>
                  );
                })}
          </div>
        </div>
        <div className="field-item">
          <div className="field-label">Buying signals</div>
          <div className="field-value">{draft.buyingSignals.join("; ") || "None"}</div>
        </div>
        <div className="field-item">
          <div className="field-label">Recommended next step</div>
          <div className="field-value">{nextAction(draft.nextAction)}</div>
        </div>
      </div>

      <div className="field-label">
        Suggested {draft.channel === "sms" ? "text" : "email"} to {draft.recipientName ?? draft.recipient} <StatusBadge status={draft.status} />
      </div>
      {draft.subject && <div style={{ margin: "6px 0 4px", fontSize: 13.5 }}><span className="muted">Subject:</span> {draft.subject}</div>}
      <div className="sales-pre" style={{ background: "var(--surface-raised)", border: "1px solid var(--hairline)", borderRadius: 6, padding: 12, margin: "6px 0 14px" }}>
        {draft.body}
      </div>

      {draft.explanation && (
        <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>
          <strong>Why:</strong> {draft.explanation}
        </p>
      )}

      <div className="grid-2" style={{ gap: 14 }}>
        <div>
          <div className="field-label">Techniques used</div>
          {draft.techniquesUsed.length === 0 ? (
            <p className="muted" style={{ fontSize: 13 }}>None — no approved technique fitted.</p>
          ) : (
            <ul style={{ paddingLeft: 18, margin: "6px 0", fontSize: 13 }}>
              {draft.techniquesUsed.map((t) => (
                <li key={t.id}>
                  <Link href={`/sales/knowledge/${t.id}`}>{t.name}</Link> <span className="muted">({CATEGORY_LABELS[t.category]})</span>
                  <div className="muted" style={{ fontSize: 12 }}>
                    Source: {t.sourceUrl ? <a href={t.sourceUrl} target="_blank" rel="noreferrer noopener">{t.sourceLabel ?? t.sourceUrl}</a> : t.sourceLabel ?? "written by you"}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <div className="field-label">Trellis facts relied on</div>
          {draft.productFactsUsed.length === 0 ? (
            <p className="muted" style={{ fontSize: 13 }}>None.</p>
          ) : (
            <ul style={{ paddingLeft: 18, margin: "6px 0", fontSize: 13 }}>
              {draft.productFactsUsed.map((f) => (
                <li key={f.id}>
                  <Link href={`/sales/product#${f.id}`}>{f.title}</Link> <span className="muted">({PRODUCT_SECTION_LABELS[f.section]})</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <p className="muted" style={{ fontSize: 11.5, marginBottom: 0 }}>
        {draft.model ? `Written by ${draft.model}` : ""}
        {draft.context.retrievalMode ? ` · techniques found by ${draft.context.retrievalMode === "hybrid" ? "meaning and wording" : "wording only"}` : ""}
        {draft.revisionInstruction ? ` · revised: “${draft.revisionInstruction}”` : draft.revisionOf ? " · regenerated" : ""}
      </p>
    </div>
  );
}
