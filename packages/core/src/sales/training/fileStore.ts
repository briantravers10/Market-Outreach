import fs from "node:fs";
import path from "node:path";

/**
 * Where uploaded training files live.
 *
 *   Local disk       development: data/uploads (gitignored with the rest of data/).
 *   Supabase Storage deployed: a private bucket, reached only with the
 *                    service-role key on the server. Browsers upload straight
 *                    to Storage with a short-lived signed URL, because Vercel
 *                    functions reject request bodies over 4.5 MB and videos
 *                    are routinely larger than that.
 *
 * On a deployment with neither (Vercel's disk is read-only and wiped between
 * requests), binary uploads are refused with the variables to set. Pasted
 * text — notes, captions, transcripts — needs no file storage and always works.
 */

export interface SignedUpload {
  /** Absolute URL the browser PUTs the file to. */
  uploadUrl: string;
  path: string;
}

export interface FileStore {
  readonly kind: "local" | "supabase";
  put(objectPath: string, data: Uint8Array, mimeType: string): Promise<void>;
  get(objectPath: string): Promise<Uint8Array>;
  delete(objectPath: string): Promise<void>;
  /** Only Supabase supports direct-from-browser uploads. */
  createSignedUpload?(objectPath: string): Promise<SignedUpload>;
}

/** Keeps object paths inside the store: no traversal, no absolute paths, no odd characters. */
export function safeObjectPath(objectPath: string): string {
  const cleaned = objectPath
    .split("/")
    .map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, "_"))
    .filter((segment) => segment && segment !== "." && segment !== "..")
    .join("/");
  if (!cleaned) throw new Error("Empty storage path.");
  return cleaned;
}

export class LocalFileStore implements FileStore {
  readonly kind = "local" as const;

  constructor(private readonly root: string) {}

  private resolve(objectPath: string): string {
    const full = path.resolve(this.root, safeObjectPath(objectPath));
    if (!full.startsWith(path.resolve(this.root) + path.sep)) throw new Error("Path escapes the upload directory.");
    return full;
  }

  async put(objectPath: string, data: Uint8Array): Promise<void> {
    const full = this.resolve(objectPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  }

  async get(objectPath: string): Promise<Uint8Array> {
    return new Uint8Array(fs.readFileSync(this.resolve(objectPath)));
  }

  async delete(objectPath: string): Promise<void> {
    const full = this.resolve(objectPath);
    if (fs.existsSync(full)) fs.unlinkSync(full);
  }
}

export class SupabaseFileStore implements FileStore {
  readonly kind = "supabase" as const;
  private bucketChecked = false;

  constructor(
    private readonly baseUrl: string,
    private readonly serviceKey: string,
    private readonly bucket: string = "sales-training"
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.serviceKey}`, apikey: this.serviceKey, ...extra };
  }

  private objectUrl(objectPath: string): string {
    return `${this.baseUrl.replace(/\/$/, "")}/storage/v1/object/${this.bucket}/${safeObjectPath(objectPath)}`;
  }

  /** Creates the private bucket on first use. A bucket that already exists is fine. */
  private async ensureBucket(): Promise<void> {
    if (this.bucketChecked) return;
    const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/storage/v1/bucket`, {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ id: this.bucket, name: this.bucket, public: false }),
    });
    if (!response.ok && response.status !== 400 && response.status !== 409) {
      throw new Error(`Could not create the storage bucket (HTTP ${response.status}).`);
    }
    this.bucketChecked = true;
  }

  async put(objectPath: string, data: Uint8Array, mimeType: string): Promise<void> {
    await this.ensureBucket();
    const response = await fetch(this.objectUrl(objectPath), {
      method: "POST",
      headers: this.headers({ "content-type": mimeType || "application/octet-stream", "x-upsert": "true" }),
      body: Buffer.from(data),
    });
    if (!response.ok) throw new Error(`Storage upload failed (HTTP ${response.status}): ${(await response.text()).slice(0, 200)}`);
  }

  async get(objectPath: string): Promise<Uint8Array> {
    const response = await fetch(this.objectUrl(objectPath), { headers: this.headers() });
    if (!response.ok) throw new Error(`Storage download failed (HTTP ${response.status}).`);
    return new Uint8Array(await response.arrayBuffer());
  }

  async delete(objectPath: string): Promise<void> {
    await fetch(`${this.baseUrl.replace(/\/$/, "")}/storage/v1/object/${this.bucket}`, {
      method: "DELETE",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ prefixes: [safeObjectPath(objectPath)] }),
    });
  }

  async createSignedUpload(objectPath: string): Promise<SignedUpload> {
    await this.ensureBucket();
    const clean = safeObjectPath(objectPath);
    const response = await fetch(
      `${this.baseUrl.replace(/\/$/, "")}/storage/v1/object/upload/sign/${this.bucket}/${clean}`,
      { method: "POST", headers: this.headers({ "content-type": "application/json" }), body: "{}" }
    );
    const text = await response.text();
    if (!response.ok) throw new Error(`Could not create an upload link (HTTP ${response.status}): ${text.slice(0, 200)}`);
    const parsed = JSON.parse(text) as { url?: string };
    if (!parsed.url) throw new Error("Storage did not return an upload link.");
    return { uploadUrl: `${this.baseUrl.replace(/\/$/, "")}/storage/v1${parsed.url}`, path: clean };
  }
}

export function selectFileStore(env: Record<string, string | undefined>, localRoot: string | null): FileStore | null {
  const url = env.SUPABASE_URL?.trim();
  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (url && key) return new SupabaseFileStore(url, key, env.SALES_STORAGE_BUCKET?.trim() || "sales-training");
  // Vercel's filesystem is read-only outside /tmp and /tmp does not survive
  // between requests, so local storage there would "accept" files and lose them.
  if (env.VERCEL || !localRoot) return null;
  return new LocalFileStore(localRoot);
}
