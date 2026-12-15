/** The one-line result a sales server action redirected back with. */
export function Notice({ notice, tone }: { notice?: string; tone?: string }) {
  if (!notice) return null;
  return (
    <div className={tone === "error" ? "auth-notice auth-notice-error" : "notice-success"} role="status" style={{ marginBottom: 16 }}>
      {notice}
    </div>
  );
}
