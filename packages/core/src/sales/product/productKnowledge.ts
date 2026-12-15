import { randomUUID } from "node:crypto";
import type { AiGateway } from "../ai/gateway";
import { rankCandidates, type RankedResult } from "../knowledge/retrieval";
import {
  PRODUCT_SECTIONS,
  PRODUCT_SECTION_LABELS,
  type ProductEntryStatus,
  type ProductKnowledgeEntry,
  type ProductSection,
  type SalesRepositories,
} from "../types";
import { logSalesActivity } from "../util";

/**
 * Trellis product knowledge: the only source of facts the AI Sales Agent may
 * state about Trellis — features, pricing, offers, claims, limitations.
 *
 * It ships EMPTY. Nothing here is invented or seeded; the owner writes it.
 * Every edit keeps the previous wording in history, and nothing automated ever
 * edits an entry: the continuous-improvement loop may only PROPOSE changes.
 */

export function isProductSection(value: unknown): value is ProductSection {
  return typeof value === "string" && (PRODUCT_SECTIONS as readonly string[]).includes(value);
}

export function productSearchText(entry: Pick<ProductKnowledgeEntry, "section" | "title" | "body">): string {
  return `${PRODUCT_SECTION_LABELS[entry.section]}: ${entry.title}\n${entry.body}`;
}

/** Sections the agent always sees in full, because they bound what it may say. */
export const ALWAYS_INCLUDED_SECTIONS: ProductSection[] = ["pricing", "approved_offers", "approved_claims", "limitations"];

export class ProductKnowledge {
  private readonly now: () => Date;

  constructor(
    private readonly repos: SalesRepositories,
    private readonly gateway: AiGateway | null,
    now?: () => Date
  ) {
    this.now = now ?? (() => new Date());
  }

  private validate(input: { section: unknown; title: string; body: string }): void {
    if (!isProductSection(input.section)) throw new Error("Choose a section.");
    if (!input.title.trim()) throw new Error("An entry needs a title.");
    if (!input.body.trim()) throw new Error("An entry needs some content.");
    if (input.body.length > 8000) throw new Error("Keep each entry under 8,000 characters; split long material into several entries.");
  }

  async create(input: { section: ProductSection; title: string; body: string; status?: ProductEntryStatus }, by: string): Promise<ProductKnowledgeEntry> {
    this.validate(input);
    const timestamp = this.now().toISOString();
    const entry = await this.repos.product.create({
      id: randomUUID(),
      section: input.section,
      title: input.title.trim().slice(0, 200),
      body: input.body.trim(),
      status: input.status ?? "active",
      version: 1,
      embedding: null,
      embeddingModel: null,
      updatedBy: by,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await logSalesActivity(this.repos.activity, "owner", "product_entry_created", `Added product knowledge: ${PRODUCT_SECTION_LABELS[entry.section]} — ${entry.title}.`, {
      subjectType: "product",
      subjectId: entry.id,
      now: this.now,
    });
    return entry;
  }

  async update(
    id: string,
    changes: Partial<{ section: ProductSection; title: string; body: string; status: ProductEntryStatus }>,
    by: string
  ): Promise<ProductKnowledgeEntry> {
    const existing = await this.repos.product.get(id);
    if (!existing) throw new Error("That entry no longer exists.");
    const next = {
      ...existing,
      section: changes.section ?? existing.section,
      title: (changes.title ?? existing.title).trim().slice(0, 200),
      body: (changes.body ?? existing.body).trim(),
      status: changes.status ?? existing.status,
    };
    this.validate(next);
    const contentChanged = next.title !== existing.title || next.body !== existing.body || next.section !== existing.section;
    if (!contentChanged && next.status === existing.status) return existing;
    const saved = await this.repos.product.update(
      {
        ...next,
        version: existing.version + 1,
        embedding: contentChanged ? null : existing.embedding,
        embeddingModel: contentChanged ? null : existing.embeddingModel,
        updatedBy: by,
        updatedAt: this.now().toISOString(),
      },
      by
    );
    await logSalesActivity(this.repos.activity, "owner", "product_entry_updated", `Updated product knowledge: ${saved.title} (v${saved.version}).`, {
      subjectType: "product",
      subjectId: id,
      now: this.now,
    });
    return saved;
  }

  async delete(id: string, by: string): Promise<void> {
    const existing = await this.repos.product.get(id);
    if (!existing) return;
    await this.repos.product.delete(id);
    await logSalesActivity(this.repos.activity, "owner", "product_entry_deleted", `Deleted product knowledge: ${existing.title} (by ${by}).`, { now: this.now });
  }

  async embed(id: string): Promise<boolean> {
    if (!this.gateway?.hasEmbeddings) return false;
    const entry = await this.repos.product.get(id);
    if (!entry) return false;
    const vectors = await this.gateway.embed([productSearchText(entry)], "embed_product_entry", id);
    if (!vectors?.[0]) return false;
    // A direct write, not `update`: an embedding is not a new version of the wording.
    await this.repos.product.update({ ...entry, embedding: vectors[0], embeddingModel: this.gateway.embeddingModel }, null);
    return true;
  }

  async search(query: string, options: { limit?: number; activeOnly?: boolean } = {}): Promise<RankedResult<ProductKnowledgeEntry>[]> {
    const entries = await this.repos.product.list({ status: options.activeOnly === false ? ["active", "draft"] : "active" });
    let queryEmbedding: number[] | null = null;
    const model = this.gateway?.embeddingModel ?? null;
    if (this.gateway?.hasEmbeddings && entries.some((e) => e.embedding) && query.trim()) {
      try {
        queryEmbedding = (await this.gateway.embed([query], "embed_query"))?.[0] ?? null;
      } catch {
        queryEmbedding = null;
      }
    }
    return rankCandidates(
      query,
      queryEmbedding,
      entries.map((e) => ({ item: e, text: productSearchText(e), embedding: e.embedding && e.embeddingModel === model ? e.embedding : null })),
      options.limit ?? 10
    );
  }

  /**
   * The facts handed to the agent for one message: every entry in the
   * sections that bound what it may promise, plus the most relevant of the
   * rest. Small knowledge bases are sent whole — retrieval only matters once
   * the material would crowd the prompt.
   */
  async factsFor(query: string, options: { maxChars?: number; extra?: number } = {}): Promise<ProductKnowledgeEntry[]> {
    const maxChars = options.maxChars ?? 14_000;
    const active = await this.repos.product.list({ status: "active" });
    const total = active.reduce((sum, e) => sum + e.title.length + e.body.length, 0);
    if (total <= maxChars) return active;
    const pinned = active.filter((e) => ALWAYS_INCLUDED_SECTIONS.includes(e.section));
    const pinnedIds = new Set(pinned.map((e) => e.id));
    const ranked = (await this.search(query, { limit: options.extra ?? 12 })).map((r) => r.item).filter((e) => !pinnedIds.has(e.id));
    const chosen = [...pinned];
    let used = pinned.reduce((sum, e) => sum + e.title.length + e.body.length, 0);
    for (const entry of ranked) {
      const size = entry.title.length + entry.body.length;
      if (used + size > maxChars) continue;
      chosen.push(entry);
      used += size;
    }
    return chosen;
  }
}
