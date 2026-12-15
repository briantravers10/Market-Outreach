"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createSignedUploadAction, teachSubmitAction } from "../../lib/salesActions";

const FORM_LIMIT = 3.5 * 1024 * 1024;
const ACCEPT = "video/*,audio/*,image/*,.pdf,.docx,.txt,.md,.srt,.vtt,.eml";

/**
 * The "Teach your AI" box: one large input, an attachment button and send.
 *
 * Small attachments travel with the message; anything that would push the
 * request over the hosting limit is uploaded straight to private storage
 * first with a signed link, so the bytes never pass through a function.
 */
export function TeachComposer({ disabled, disabledReason, largeUploads }: { disabled: boolean; disabledReason: string | null; largeUploads: boolean }) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const textArea = useRef<HTMLTextAreaElement>(null);

  function addFiles(list: FileList | null) {
    if (!list) return;
    setFiles((current) => {
      const names = new Set(current.map((f) => `${f.name}:${f.size}`));
      return [...current, ...Array.from(list).filter((f) => !names.has(`${f.name}:${f.size}`))].slice(0, 20);
    });
    setResult(null);
  }

  function grow() {
    const el = textArea.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 420)}px`;
  }

  async function submit(event?: React.FormEvent) {
    event?.preventDefault();
    if (disabled || busy) return;
    if (!message.trim() && files.length === 0) {
      setResult({ ok: false, text: "Paste a link, attach something, or write a few words first." });
      return;
    }
    setResult(null);
    const form = new FormData();
    form.set("message", message);
    const stored: Array<{ path: string; filename: string; mimeType: string; sizeBytes: number }> = [];
    let inForm = 0;
    // Smallest first, so as many as possible go with the message itself.
    for (const file of [...files].sort((a, b) => a.size - b.size)) {
      if (inForm + file.size <= FORM_LIMIT) {
        form.append("files", file);
        inForm += file.size;
        continue;
      }
      if (!largeUploads) {
        setResult({ ok: false, text: `${file.name} is too large to send here (${(file.size / 1024 / 1024).toFixed(1)} MB). Large files need Supabase Storage configured; paste the transcript or text instead.` });
        return;
      }
      setBusy(`Uploading ${file.name}…`);
      const signed = await createSignedUploadAction({ filename: file.name, mimeType: file.type, sizeBytes: file.size });
      if (!signed.ok) {
        setBusy(null);
        setResult({ ok: false, text: `${file.name}: ${signed.message}` });
        return;
      }
      const response = await fetch(signed.uploadUrl, {
        method: "PUT",
        headers: { "content-type": file.type || "application/octet-stream", "x-upsert": "false" },
        body: file,
      }).catch(() => null);
      if (!response?.ok) {
        setBusy(null);
        setResult({ ok: false, text: `Uploading ${file.name} failed${response ? ` (HTTP ${response.status})` : ""}. Nothing was submitted; try again.` });
        return;
      }
      stored.push({ path: signed.path, filename: file.name, mimeType: file.type, sizeBytes: file.size });
    }
    form.set("stored", JSON.stringify(stored));
    setBusy("Reading what you sent…");
    try {
      const outcome = await teachSubmitAction(form);
      setResult({ ok: outcome.ok, text: outcome.message });
      if (outcome.submissionId) {
        setMessage("");
        setFiles([]);
        if (textArea.current) textArea.current.style.height = "";
      }
      router.refresh();
    } catch {
      setResult({ ok: false, text: "Could not reach the server. Nothing was lost — try again." });
    } finally {
      setBusy(null);
    }
  }

  return (
    <form
      className={`teach-composer${disabled ? " is-disabled" : ""}`}
      onSubmit={submit}
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        if (!disabled) addFiles(e.dataTransfer.files);
      }}
    >
      <label htmlFor="teach-message" className="sr-only">What should your AI learn?</label>
      <textarea
        id="teach-message"
        ref={textArea}
        className="teach-input"
        rows={3}
        value={message}
        disabled={disabled}
        placeholder={"Paste a link, attach a file, or just tell me how you sell.\ne.g. https://www.instagram.com/reel/…  — use this when someone says it's too expensive"}
        onChange={(e) => {
          setMessage(e.target.value);
          grow();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
        }}
      />
      {files.length > 0 && (
        <ul className="teach-files" aria-label="Attachments">
          {files.map((file) => (
            <li key={`${file.name}:${file.size}`} className="teach-file">
              <span className="teach-file-name">{file.name}</span>
              <span className="teach-file-size">{file.size >= 1024 * 1024 ? `${(file.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(file.size / 1024))} KB`}</span>
              <button type="button" className="teach-file-remove" aria-label={`Remove ${file.name}`} onClick={() => setFiles((c) => c.filter((f) => f !== file))} disabled={Boolean(busy)}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="teach-bar">
        <input ref={fileInput} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
        <button type="button" className="teach-attach" onClick={() => fileInput.current?.click()} disabled={disabled || Boolean(busy)} aria-label="Attach files">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
          <span>Attach</span>
        </button>
        <span className="teach-hint">{busy ?? (disabled ? disabledReason : "Videos, screenshots, documents, scripts, email threads")}</span>
        <button type="submit" className="teach-send" disabled={disabled || Boolean(busy)} aria-label="Teach">
          {busy ? "Working…" : "Teach"}
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      </div>
      {result && (
        <p className={result.ok ? "notice-success teach-result" : "auth-notice auth-notice-error teach-result"} role="status">
          {result.text}
        </p>
      )}
    </form>
  );
}
