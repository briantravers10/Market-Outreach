"use client";

import { useState } from "react";
import { createSignedUploadAction, registerUploadAction } from "../../lib/salesActions";

/**
 * Uploads a large file (a screen recording, a long video) straight from the
 * browser to private Supabase Storage with a short-lived signed link, then
 * records it. The bytes never pass through a Vercel function, which would
 * reject anything over 4.5 MB.
 */
export function LargeUpload({ disabled, reason }: { disabled: boolean; reason: string | null }) {
  const [status, setStatus] = useState<{ tone: "ok" | "error" | "busy"; text: string } | null>(null);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = form.elements.namedItem("file") as HTMLInputElement;
    const title = (form.elements.namedItem("title") as HTMLInputElement).value.trim();
    const file = input.files?.[0];
    if (!file) return setStatus({ tone: "error", text: "Choose a file." });
    setStatus({ tone: "busy", text: `Preparing upload of ${file.name}…` });
    const signed = await createSignedUploadAction({ filename: file.name, mimeType: file.type, sizeBytes: file.size });
    if (!signed.ok) return setStatus({ tone: "error", text: signed.message });
    setStatus({ tone: "busy", text: `Uploading ${(file.size / 1024 / 1024).toFixed(1)} MB…` });
    const response = await fetch(signed.uploadUrl, {
      method: "PUT",
      headers: { "content-type": file.type || "application/octet-stream", "x-upsert": "false" },
      body: file,
    }).catch((error: unknown) => ({ ok: false, status: 0, statusText: String(error) }) as Response);
    if (!response.ok) return setStatus({ tone: "error", text: `Upload failed (HTTP ${response.status}). Nothing was recorded; try again.` });
    const registered = await registerUploadAction({ path: signed.path, filename: file.name, mimeType: file.type, sizeBytes: file.size, title: title || undefined });
    setStatus({ tone: registered.ok ? "ok" : "error", text: registered.message });
    if (registered.ok) form.reset();
  }

  return (
    <form onSubmit={onSubmit} className="verify-form" style={{ marginTop: 0 }}>
      <div>
        <label className="field-label" htmlFor="large-file">Large file (up to 200 MB)</label>
        <input id="large-file" name="file" type="file" className="auth-input" disabled={disabled} accept="video/*,audio/*,image/*,.pdf,.docx,.txt,.md,.srt,.vtt" />
      </div>
      <div>
        <label className="field-label" htmlFor="large-title">Title (optional)</label>
        <input id="large-title" name="title" className="auth-input" disabled={disabled} placeholder="e.g. Objection handling workshop" />
      </div>
      <div className="verify-form-submit">
        <button className="btn btn-secondary" type="submit" disabled={disabled || status?.tone === "busy"}>
          Upload large file
        </button>
        {disabled && reason && <p className="muted" style={{ fontSize: 12.5, margin: "8px 0 0" }}>{reason}</p>}
        {status && (
          <p className={status.tone === "error" ? "auth-notice auth-notice-error" : status.tone === "ok" ? "notice-success" : "muted"} style={{ marginTop: 8 }}>
            {status.text}
          </p>
        )}
      </div>
    </form>
  );
}
