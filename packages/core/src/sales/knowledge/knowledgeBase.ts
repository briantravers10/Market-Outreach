import { randomUUID } from "node:crypto";
import type { AiGateway } from "../ai/gateway";
import {
  TECHNIQUE_CATEGORIES,
  type SalesRepositories,
  type SalesTechnique,
  type TechniqueCategory,
  type TechniqueOrigin,
  type TechniqueStatus,
} from "../types";
import { logSalesActivity, normalizeForHash, sha256 } from "../util";
import { rankCandidates, type RankedResult } from "./retrieval";

/**
 * The sales knowledge base: what the Training Agent learned, what the owner
 * approved, and what the Response Agent is allowed to use.
 *
 * Status is the whole safety model here:
 *
 *   pending_review  learned, not yet trusted. Never used in a customer reply.
 *   approved        used by the Response Agent.
 *   disabled        was approved; switched off without being thrown away.
 *   rejected        kept so the same advice is not re-imported as "new".
 *
 * Nothing the system does automatically moves a technique to approved, and
 * nothing it does automatically edits an approved technique. Suggested changes
 * go to proposals for the owner to accept.
 */

export interface TechniqueInput {
  name: string;
  category: TechniqueCategory;
  explanation?: string;
  whyItWorks?: string;
  exampleObjection?: string;
  recommendedResponse?: string;
  alternativeResponses?: string[];
  whenToUse?: string;
  whenNotToUse?: string;
  channels?: Array<"email" | "sms">;
  tags?: string[];
}

export interface TechniqueSourceRef {
  sourceId?: string | null;
  sourceItemId?: string | null;
  sourceLabel?: string | null;
  sourceUrl?: string | null;
  sourceExcerpt?: string | null;
}

export function isTechniqueCategory(value: unknown): value is TechniqueCategory {
  return typeof value === "string" && (TECHNIQUE_CATEGORIES as readonly string[]).includes(value);
}

/**
 * What makes two techniques "the same advice".
 *
 * Name plus the recommended wording, normalised. Two creators teaching the
 * same idea in different words are different entries (and both are worth
 * keeping as alternatives); the same post imported twice is not.
 */
export function techniqueHash(input: { name: string; category: string; recommendedResponse?: string; explanation?: string }): string {
  return sha256(
    [normalizeForHash(input.name), input.category, normalizeForHash(input.recommendedResponse || input.explanation || "")].join("|")
  );
}

/** The text a technique is embedded and lexically searched by. */
export function techniqueSearchText(t: Pick<SalesTechnique, "name" | "category" | "explanation" | "exampleObjection" | "recommendedResponse" | "whenToUse" | "tags">): string {
  return [
    t.name,
    t.category.replace(/_/g, " "),
    t.explanation,
    `Objection: ${t.exampleObjection}`,
    `Response: ${t.recommendedResponse}`,
    `Use when: ${t.whenToUse}`,
    t.tags.join(", "),
  ].join("\n");
}

function clean(value: string | undefined | null, max = 4000): string {
  return (value ?? "").trim().slice(0, max);
}

function cleanList(values: string[] | undefined, maxItems = 10, maxLength = 1500): string[] {
  return (values ?? []).map((v) => clean(v, maxLength)).filter(Boolean).slice(0, maxItems);
}

export class KnowledgeBase {
  private readonly now: () => Date;

  constructor(
    private readonly repos: SalesRepositories,
    private readonly gateway: AiGateway | null,
    now?: () => Date
  ) {
    this.now = now ?? (() => new Date());
  }

  private build(input: TechniqueInput, origin: TechniqueOrigin, status: TechniqueStatus, source: TechniqueSourceRef): SalesTechnique {
    if (!clean(input.name)) throw new Error("A technique needs a name.");
    if (!isTechniqueCategory(input.category)) throw new Error(`Unknown category: ${String(input.category)}`);
    const timestamp = this.now().toISOString();
    const technique: SalesTechnique = {
      id: randomUUID(),
      name: clean(input.name, 200),
      category: input.category,
      explanation: clean(input.explanation),
      whyItWorks: clean(input.whyItWorks),
      exampleObjection: clean(input.exampleObjection, 1500),
      recommendedResponse: clean(input.recommendedResponse),
      alternativeResponses: cleanList(input.alternativeResponses),
      whenToUse: clean(input.whenToUse, 2000),
      whenNotToUse: clean(input.whenNotToUse, 2000),
      channels: (input.channels ?? ["email", "sms"]).filter((c) => c === "email" || c === "sms"),
      tags: cleanList(input.tags, 15, 60).map((t) => t.toLowerCase()),
      status,
      origin,
      sourceId: source.sourceId ?? null,
      sourceItemId: source.sourceItemId ?? null,
      sourceLabel: source.sourceLabel ?? null,
      sourceUrl: source.sourceUrl ?? null,
      sourceExcerpt: source.sourceExcerpt ? clean(source.sourceExcerpt, 1000) : null,
      contentHash: "",
      embedding: null,
      embeddingModel: null,
      timesUsed: 0,
      timesApproved: 0,
      timesEdited: 0,
      timesRejected: 0,
      replies: 0,
      positiveReplies: 0,
      meetingsBooked: 0,
      demosBooked: 0,
      conversions: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      reviewedAt: null,
      reviewedBy: null,
    };
    technique.contentHash = techniqueHash(technique);
    return technique;
  }

  /** A technique the owner typed in. Approved on creation — they wrote it. */
  async createManual(input: TechniqueInput, by: string, source: TechniqueSourceRef = {}): Promise<{ technique: SalesTechnique; created: boolean }> {
    const technique = this.build(input, "manual", "approved", { sourceLabel: "Entered by hand", ...source });
    technique.reviewedAt = technique.createdAt;
    technique.reviewedBy = by;
    const result = await this.repos.techniques.insertIfNew(technique);
    if (result.created) {
      await logSalesActivity(this.repos.activity, "owner", "technique_created", `Added "${technique.name}" by hand.`, {
        subjectType: "technique",
        subjectId: technique.id,
        now: this.now,
      });
    }
    return result;
  }

  /** A technique the Training Agent extracted. Always waits for review. */
  async addExtracted(input: TechniqueInput, source: TechniqueSourceRef): Promise<{ technique: SalesTechnique; created: boolean }> {
    return this.repos.techniques.insertIfNew(this.build(input, "extracted", "pending_review", source));
  }

  /** A technique proposed from successful conversations. Waits for review. */
  async addProposed(input: TechniqueInput, source: TechniqueSourceRef): Promise<{ technique: SalesTechnique; created: boolean }> {
    return this.repos.techniques.insertIfNew(this.build(input, "proposed", "pending_review", source));
  }

  async edit(id: string, changes: Partial<TechniqueInput>, by: string): Promise<SalesTechnique> {
    const existing = await this.repos.techniques.get(id);
    if (!existing) throw new Error("That technique no longer exists.");
    if (changes.category !== undefined && !isTechniqueCategory(changes.category)) {
      throw new Error(`Unknown category: ${String(changes.category)}`);
    }
    const updated: SalesTechnique = {
      ...existing,
      name: changes.name !== undefined ? clean(changes.name, 200) || existing.name : existing.name,
      category: changes.category ?? existing.category,
      explanation: changes.explanation !== undefined ? clean(changes.explanation) : existing.explanation,
      whyItWorks: changes.whyItWorks !== undefined ? clean(changes.whyItWorks) : existing.whyItWorks,
      exampleObjection: changes.exampleObjection !== undefined ? clean(changes.exampleObjection, 1500) : existing.exampleObjection,
      recommendedResponse:
        changes.recommendedResponse !== undefined ? clean(changes.recommendedResponse) : existing.recommendedResponse,
      alternativeResponses:
        changes.alternativeResponses !== undefined ? cleanList(changes.alternativeResponses) : existing.alternativeResponses,
      whenToUse: changes.whenToUse !== undefined ? clean(changes.whenToUse, 2000) : existing.whenToUse,
      whenNotToUse: changes.whenNotToUse !== undefined ? clean(changes.whenNotToUse, 2000) : existing.whenNotToUse,
      channels: changes.channels ?? existing.channels,
      tags: changes.tags !== undefined ? cleanList(changes.tags, 15, 60).map((t) => t.toLowerCase()) : existing.tags,
      updatedAt: this.now().toISOString(),
      reviewedBy: by,
      reviewedAt: this.now().toISOString(),
    };
    const newHash = techniqueHash(updated);
    if (newHash !== existing.contentHash) {
      const clash = (await this.repos.techniques.list({ limit: 5000 })).find((t) => t.contentHash === newHash && t.id !== id);
      if (clash) throw new Error(`That wording duplicates "${clash.name}", which is already in the knowledge base.`);
      updated.contentHash = newHash;
      // The meaning changed, so the old vector no longer describes it.
      updated.embedding = null;
      updated.embeddingModel = null;
    }
    await this.repos.techniques.update(updated);
    await logSalesActivity(this.repos.activity, "owner", "technique_edited", `Edited "${updated.name}".`, {
      subjectType: "technique",
      subjectId: id,
      now: this.now,
    });
    return updated;
  }

  async setStatus(id: string, status: TechniqueStatus, by: string): Promise<SalesTechnique> {
    const existing = await this.repos.techniques.get(id);
    if (!existing) throw new Error("That technique no longer exists.");
    const updated = { ...existing, status, reviewedAt: this.now().toISOString(), reviewedBy: by, updatedAt: this.now().toISOString() };
    await this.repos.techniques.update(updated);
    const verb = { approved: "Approved", rejected: "Rejected", disabled: "Disabled", pending_review: "Returned to review" }[status];
    await logSalesActivity(this.repos.activity, "owner", `technique_${status}`, `${verb} "${existing.name}".`, {
      subjectType: "technique",
      subjectId: id,
      now: this.now,
    });
    return updated;
  }

  async delete(id: string, by: string): Promise<void> {
    const existing = await this.repos.techniques.get(id);
    if (!existing) return;
    await this.repos.techniques.delete(id);
    await logSalesActivity(this.repos.activity, "owner", "technique_deleted", `Deleted "${existing.name}" (by ${by}).`, {
      subjectType: "technique",
      subjectId: id,
      now: this.now,
    });
  }

  /** Computes and stores the embedding. No-op without an embeddings provider. */
  async embed(id: string): Promise<boolean> {
    if (!this.gateway?.hasEmbeddings) return false;
    const technique = await this.repos.techniques.get(id);
    if (!technique) return false;
    const vectors = await this.gateway.embed([techniqueSearchText(technique)], "embed_technique", id);
    if (!vectors?.[0]) return false;
    await this.repos.techniques.update({ ...technique, embedding: vectors[0], embeddingModel: this.gateway.embeddingModel });
    return true;
  }

  /**
   * Search, for the dashboard and for the Response Agent.
   *
   * `approvedOnly` is what the Response Agent passes. The dashboard search
   * shows everything so the owner can find a pending technique to review.
   */
  async search(
    query: string,
    options: {
      approvedOnly?: boolean;
      category?: TechniqueCategory;
      channel?: "email" | "sms";
      limit?: number;
      boostCategories?: TechniqueCategory[];
      useEmbeddings?: boolean;
    } = {}
  ): Promise<{ results: RankedResult<SalesTechnique>[]; mode: "hybrid" | "lexical" }> {
    const candidates = await this.repos.techniques.list({
      status: options.approvedOnly ? "approved" : ["approved", "pending_review", "disabled"],
      category: options.category,
      limit: 5000,
    });
    const filtered = options.channel ? candidates.filter((t) => t.channels.length === 0 || t.channels.includes(options.channel!)) : candidates;

    let queryEmbedding: number[] | null = null;
    const wantsEmbeddings = options.useEmbeddings !== false && this.gateway?.hasEmbeddings && filtered.some((t) => t.embedding);
    if (wantsEmbeddings && query.trim()) {
      try {
        queryEmbedding = (await this.gateway!.embed([query], "embed_query"))?.[0] ?? null;
      } catch {
        // Budget reached or provider down: lexical search still works, and
        // a search box that errors is worse than one that is slightly less clever.
        queryEmbedding = null;
      }
    }
    // Only compare like with like: a vector from another embedding model is noise.
    const model = this.gateway?.embeddingModel ?? null;
    const boosts = new Set(options.boostCategories ?? []);
    const results = rankCandidates(
      query,
      queryEmbedding,
      filtered.map((t) => ({
        item: t,
        text: techniqueSearchText(t),
        embedding: t.embedding && t.embeddingModel === model ? t.embedding : null,
        boost: boosts.has(t.category) ? 0.15 : 0,
      })),
      options.limit ?? 20
    );
    return { results, mode: queryEmbedding ? "hybrid" : "lexical" };
  }
}
