import { inflateRawSync } from "node:zlib";

/**
 * Getting readable text out of an uploaded file without a dependency per format.
 *
 *   text, markdown, csv, json   decoded as UTF-8
 *   html                        tags stripped
 *   .vtt / .srt subtitles       cue numbers and timestamps stripped
 *   .docx                       word/document.xml read straight out of the zip
 *   pdf                         not converted here — the model reads PDFs directly
 *   images                      not converted here — the model reads them directly
 *
 * Returns null for anything it cannot read, and the caller says so, rather
 * than feeding the model a page of binary.
 */

export type UploadKind = "video" | "audio" | "image" | "pdf" | "text" | "subtitle" | "docx" | "unsupported";

export function classifyUpload(filename: string, mimeType: string): UploadKind {
  const name = filename.toLowerCase();
  const mime = (mimeType || "").toLowerCase();
  if (name.endsWith(".vtt") || name.endsWith(".srt") || mime === "text/vtt") return "subtitle";
  if (mime.startsWith("video/") || /\.(mp4|mov|webm|m4v|mpeg)$/.test(name)) return "video";
  if (mime.startsWith("audio/") || /\.(mp3|m4a|wav|ogg)$/.test(name)) return "audio";
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/.test(name)) return "image";
  if (mime === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (name.endsWith(".docx") || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "message/rfc822" || /\.(txt|md|markdown|csv|json|html?|eml)$/.test(name)) return "text";
  return "unsupported";
}

export function stripSubtitles(text: string): string {
  return text
    .replace(/^WEBVTT.*$/m, "")
    .split(/\r?\n/)
    .filter((line) => !/^\d+$/.test(line.trim()) && !/-->/.test(line) && !/^(NOTE|STYLE|REGION)\b/.test(line.trim()))
    .map((line) => line.replace(/<[^>]+>/g, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

/** Reads one file out of a zip archive. Handles stored and deflated entries, which is all .docx uses. */
export function readZipEntry(zip: Uint8Array, entryName: string): Uint8Array | null {
  const buffer = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  // End of central directory record: scan back from the end for its signature.
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const entries = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries && offset + 46 <= buffer.length; n++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeader = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (name === entryName) {
      const localNameLength = buffer.readUInt16LE(localHeader + 26);
      const localExtraLength = buffer.readUInt16LE(localHeader + 28);
      const start = localHeader + 30 + localNameLength + localExtraLength;
      const data = buffer.subarray(start, start + compressedSize);
      if (method === 0) return new Uint8Array(data);
      if (method === 8) return new Uint8Array(inflateRawSync(data));
      return null;
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

export function docxToText(data: Uint8Array): string | null {
  const xml = readZipEntry(data, "word/document.xml");
  if (!xml) return null;
  const text = Buffer.from(xml)
    .toString("utf8")
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text || null;
}

/** Text for the kinds that have it; null for media the model must read itself. */
export function extractUploadText(kind: UploadKind, data: Uint8Array, filename: string): string | null {
  const decoded = () => Buffer.from(data).toString("utf8").replace(/^﻿/, "");
  switch (kind) {
    case "subtitle":
      return stripSubtitles(decoded()) || null;
    case "text":
      return (/\.html?$/i.test(filename) ? stripHtml(decoded()) : decoded().trim()) || null;
    case "docx":
      return docxToText(data);
    default:
      return null;
  }
}

export function imageMediaType(filename: string, mimeType: string): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  const mime = mimeType.toLowerCase();
  if (mime === "image/png" || filename.toLowerCase().endsWith(".png")) return "image/png";
  if (mime === "image/jpeg" || mime === "image/jpg" || /\.jpe?g$/i.test(filename)) return "image/jpeg";
  if (mime === "image/gif" || filename.toLowerCase().endsWith(".gif")) return "image/gif";
  if (mime === "image/webp" || filename.toLowerCase().endsWith(".webp")) return "image/webp";
  return null;
}
