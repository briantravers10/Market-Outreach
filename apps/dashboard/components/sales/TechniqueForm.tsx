import { CATEGORY_LABELS, TECHNIQUE_CATEGORIES, type SalesTechnique } from "@market-outreach/core";

/** The full set of knowledge-base fields, shared by "add" and "edit". */
export function TechniqueForm({
  action,
  technique,
  submitLabel,
  disabled,
}: {
  action: (form: FormData) => Promise<void>;
  technique?: SalesTechnique;
  submitLabel: string;
  disabled: boolean;
}) {
  const t = technique;
  const area = (name: string, label: string, value: string | undefined, rows = 3, hint?: string) => (
    <div className="verify-form-wide">
      <label className="field-label" htmlFor={`t-${name}`}>{label}</label>
      {hint && <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>{hint}</div>}
      <textarea id={`t-${name}`} name={name} className="auth-input" rows={rows} style={{ width: "100%" }} defaultValue={value ?? ""} disabled={disabled} />
    </div>
  );
  return (
    <form action={action} className="verify-form">
      {t && <input type="hidden" name="id" value={t.id} />}
      <div>
        <label className="field-label" htmlFor="t-name">Technique name</label>
        <input id="t-name" name="name" className="auth-input" style={{ width: "100%" }} required defaultValue={t?.name ?? ""} disabled={disabled} />
      </div>
      <div>
        <label className="field-label" htmlFor="t-category">Category</label>
        <select id="t-category" name="category" className="auth-input" style={{ width: "100%" }} defaultValue={t?.category ?? "objection_handling"} disabled={disabled}>
          {TECHNIQUE_CATEGORIES.map((c) => (
            <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
          ))}
        </select>
      </div>
      {area("explanation", "What it is", t?.explanation)}
      {area("whyItWorks", "Why it works", t?.whyItWorks, 2)}
      {area("exampleObjection", "Example customer message or objection", t?.exampleObjection, 2)}
      {area("recommendedResponse", "Recommended response", t?.recommendedResponse, 3)}
      {area("alternativeResponses", "Alternative responses", t?.alternativeResponses.join("\n"), 3, "One per line.")}
      {area("whenToUse", "When to use it", t?.whenToUse, 2)}
      {area("whenNotToUse", "When not to use it", t?.whenNotToUse, 2)}
      <div>
        <span className="field-label">Channels</span>
        <label style={{ marginRight: 14, fontSize: 13 }}>
          <input style={{ width: "auto" }} type="checkbox" name="channels" value="email" defaultChecked={!t || t.channels.includes("email")} disabled={disabled} /> Email
        </label>
        <label style={{ fontSize: 13 }}>
          <input style={{ width: "auto" }} type="checkbox" name="channels" value="sms" defaultChecked={!t || t.channels.includes("sms")} disabled={disabled} /> Text
        </label>
      </div>
      <div>
        <label className="field-label" htmlFor="t-tags">Tags (comma-separated)</label>
        <input id="t-tags" name="tags" className="auth-input" style={{ width: "100%" }} defaultValue={t?.tags.join(", ") ?? ""} disabled={disabled} />
      </div>
      <div className="verify-form-submit">
        <button className="btn btn-primary" type="submit" disabled={disabled}>{submitLabel}</button>
      </div>
    </form>
  );
}
