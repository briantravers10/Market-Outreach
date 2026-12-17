import type { AiGateway } from "../ai/gateway";
import type { KnowledgeBase } from "../knowledge/knowledgeBase";
import { isTechniqueCategory } from "../knowledge/knowledgeBase";
import type { SalesRepositories, TechniqueCategory } from "../types";
import { TECHNIQUE_CATEGORIES } from "../types";
import { logSalesActivity, UNTRUSTED_CONTENT_RULE, wrapUntrusted } from "../util";
import { TRELLIS_PROFILE, type AssistantProfile } from "./profile";

/**
 * Learning from the owner's edits.
 *
 * When the owner changes an AI-written draft before sending it, this works out
 * what changed and whether it is a one-off correction (a fact about this
 * customer, a typo) or something the owner will want every time (a tone, a
 * phrase they never use, a better way to answer an objection). Only the
 * latter becomes a lesson, and only as a proposal in Review: approved
 * knowledge is never changed automatically.
 */

export interface EditLearningDeps {
  repos: SalesRepositories;
  gateway: AiGateway;
  kb: KnowledgeBase;
  profile?: AssistantProfile;
  now?: () => Date;
}

export type EditClassification = "no_lesson" | "one_off" | "reusable_technique" | "style_preference";

export interface EditLearningResult {
  classification: EditClassification;
  summary: string;
  lessonId: string | null;
}

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["what_changed", "classification", "reason", "lesson"],
  properties: {
    what_changed: { type: "string" },
    classification: { type: "string", enum: ["no_lesson", "one_off", "reusable_technique", "style_preference"] },
    reason: { type: "string" },
    lesson: {
      type: "object",
      additionalProperties: false,
      required: ["name", "category", "explanation", "why_it_works", "example_objection", "recommended_response", "when_to_use", "when_not_to_use"],
      properties: {
        name: { type: "string" },
        category: { type: "string", enum: [...TECHNIQUE_CATEGORIES] },
        explanation: { type: "string" },
        why_it_works: { type: "string" },
        example_objection: { type: "string" },
        recommended_response: { type: "string" },
        when_to_use: { type: "string" },
        when_not_to_use: { type: "string" },
      },
    },
  },
} as const;

interface RawResult {
  what_changed: string;
  classification: string;
  reason: string;
  lesson?: {
    name: string;
    category: string;
    explanation: string;
    why_it_works: string;
    example_objection: string;
    recommended_response: string;
    when_to_use: string;
    when_not_to_use: string;
  };
}

/** Ignore whitespace and punctuation-only differences: those are not edits worth learning from. */
export function meaningfulEdit(before: string, after: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim();
  return norm(before) !== norm(after);
}

export class EditLearning {
  private readonly now: () => Date;

  constructor(private readonly deps: EditLearningDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async learnFromEdit(draftId: string): Promise<EditLearningResult> {
    const draft = await this.deps.repos.drafts.get(draftId);
    if (!draft) return { classification: "no_lesson", summary: "Draft no longer exists.", lessonId: null };
    if (draft.context.practice) return { classification: "no_lesson", summary: "Practice draft.", lessonId: null };
    if (!meaningfulEdit(draft.originalBody, draft.body)) return { classification: "no_lesson", summary: "No meaningful change.", lessonId: null };

    const profile = this.deps.profile ?? TRELLIS_PROFILE;
    // A campaign email is a first message to a business that has not written
    // to us; there is no customer message, and the footer (address, opt-out)
    // is ours, not the owner's wording, so it is left out of the comparison.
    const campaign = Boolean(draft.context.campaignId);
    const followUp = draft.context.campaignStep === "follow_up";
    const withoutFooter = (text: string) => {
      const at = text.lastIndexOf("\n\n--\n");
      return campaign && at >= 0 ? text.slice(0, at).trimEnd() : text;
    };
    const before = withoutFooter(draft.originalBody);
    const after = withoutFooter(draft.body);
    if (!meaningfulEdit(before, after)) return { classification: "no_lesson", summary: "No meaningful change.", lessonId: null };
    const situation = campaign
      ? `The assistant wrote a ${followUp ? "follow-up to a first-contact email that got no reply" : "first-contact sales email to a business that has never heard from us"}; the owner changed it before it was sent. Work out what changed and whether it should shape future outreach emails.`
      : "The assistant drafted a reply to a customer; the owner changed it before sending. Work out what changed and whether it should shape future replies.";
    const style = await this.deps.repos.techniques.list({ status: "approved", category: "communication_style", limit: 20 });
    const { data } = await this.deps.gateway.generateJson<RawResult>(
      {
        purpose: "learn_from_edit",
        effort: "low",
        maxTokens: 1500,
        system: `You help ${profile.businessName}'s sales assistant learn from its owner. ${profile.businessDescription}

${situation}

classification:
- "no_lesson": trivial changes (typos, formatting, a greeting swapped for an equivalent).
- "one_off": the change only makes sense for this customer or situation (a fact about them, a date, a correction of something specific to this conversation).
- "style_preference": the owner's general way of writing — tone, length, formality, words or phrases they avoid or prefer, how direct or pushy to be. Use category communication_style.
- "reusable_technique": a better way to handle this kind of customer message or objection that would apply to other customers.

Be conservative: when in doubt it is one_off. what_changed: one plain sentence. reason: one sentence on why you classified it that way.
For style_preference or reusable_technique, write the lesson as the owner would want it applied in future (example_objection is a realistic customer message, recommended_response follows the owner's version). Never invent prices, features or promises. For no_lesson or one_off, fill the lesson fields with empty strings and category "communication_style".
${style.length ? `\nAlready-approved preferences (do not propose these again):\n${style.map((s) => `- ${s.name}: ${s.explanation}`).join("\n")}` : ""}

${UNTRUSTED_CONTENT_RULE}`,
        content: [
          {
            type: "text",
            text: [
              campaign
                ? `To: ${draft.businessName ?? draft.recipient}. This is outreach, not a reply: there is no customer message.`
                : wrapUntrusted("customer message", draft.context.inboundBody ?? "(not recorded)", 3000),
              wrapUntrusted("assistant draft", before, 4000),
              wrapUntrusted("what the owner sent", after, 4000),
            ].join("\n\n"),
          },
        ],
        schema: SCHEMA as unknown as Record<string, unknown>,
      },
      draft.id
    );

    const classification: EditClassification = (["no_lesson", "one_off", "reusable_technique", "style_preference"] as const).includes(data.classification as EditClassification)
      ? (data.classification as EditClassification)
      : "one_off";
    const summary = (data.what_changed ?? "").slice(0, 500);

    if ((classification !== "reusable_technique" && classification !== "style_preference") || !data.lesson?.name?.trim()) {
      await logSalesActivity(this.deps.repos.activity, "training_agent", "edit_reviewed", `Your edit to the reply to ${draft.recipient} looked like a ${classification === "one_off" ? "one-off correction" : "minor change"}; no lesson proposed.`, {
        subjectType: "draft",
        subjectId: draft.id,
        now: this.now,
      });
      return { classification, summary, lessonId: null };
    }

    const category: TechniqueCategory =
      classification === "style_preference"
        ? "communication_style"
        : isTechniqueCategory(data.lesson.category)
          ? data.lesson.category
          : campaign
            ? followUp
              ? "follow_ups"
              : "cold_outreach"
            : draft.channel === "sms"
              ? "text_communication"
              : "email_communication";
    const { technique, created } = await this.deps.kb.addProposed(
      {
        name: data.lesson.name,
        category,
        explanation: data.lesson.explanation,
        whyItWorks: data.lesson.why_it_works,
        exampleObjection: data.lesson.example_objection,
        recommendedResponse: data.lesson.recommended_response,
        whenToUse: data.lesson.when_to_use,
        whenNotToUse: data.lesson.when_not_to_use,
        channels: [draft.channel],
        tags: ["from-your-edit"],
      },
      {
        sourceLabel: campaign
          ? `Your edit to a campaign email to ${draft.businessName ?? draft.recipient}`
          : `Your edit to a reply to ${draft.recipientName ?? draft.recipient}`,
        sourceExcerpt: `What changed: ${summary}`.slice(0, 500),
      }
    );
    if (created) {
      await this.deps.repos.techniques.update({
        ...technique,
        origin: "learned_from_edit",
        relationNote: data.reason ? `Learned from your edit: ${data.reason}`.slice(0, 500) : technique.relationNote,
      });
      await logSalesActivity(this.deps.repos.activity, "training_agent", "edit_lesson_proposed", `Proposed "${technique.name}" from your edit to the reply to ${draft.recipient}. It is waiting in Review.`, {
        subjectType: "technique",
        subjectId: technique.id,
        now: this.now,
      });
    }
    return { classification, summary, lessonId: technique.id };
  }
}
