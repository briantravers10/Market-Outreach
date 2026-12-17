import { CommsService, approvalFingerprint } from "../../comms/commsService";
import type { EmailProvider, SendResult, SmsProvider } from "../../comms/types";
import type { Repositories } from "../../types";
import type { SalesDraft } from "../types";
import { errorMessage, logSalesActivity, sha256 } from "../util";
import type { SentMail } from "../integrations/mailbox";
import { mailboxClient, type MailboxDeps } from "../integrations/mailboxSync";
import type { DraftService } from "./drafts";
import type { SalesQueue } from "../queue/salesQueue";
import { meaningfulEdit } from "../teach/editLearning";

/**
 * The owner's decisions on a draft: send it (as written or edited), keep it
 * for later, reject it, or rate it.
 *
 * Sending goes through the Communications Centre's approval gate — the
 * approval is recorded for exactly the words being sent, and the send refuses
 * if they changed in between. On top of that, at the moment of sending:
 *   - the opt-out list is checked again (someone may have said stop since),
 *   - warnings from the grounding check must have been acknowledged,
 *   - a reply to an email that arrived in a connected mailbox goes out from
 *     that mailbox, in that thread — never quietly from another address.
 */

export interface ApprovalDeps extends MailboxDeps {
  drafts: DraftService;
  /** Fallback providers for drafts with no mailbox (Resend / Twilio). */
  email: EmailProvider;
  sms: SmsProvider;
  /** When given, a sent draft the owner edited is queued for "learn from your edit". */
  queue?: SalesQueue | null;
}

export type DecisionResult = { ok: true; draft: SalesDraft; message: string } | { ok: false; draft: SalesDraft | null; message: string };

const OPEN: SalesDraft["status"][] = ["pending", "approved", "send_failed"];

/**
 * A short fingerprint of the words on screen. The page sends it back with
 * "Approve & send", so a draft that changed in another tab (a regeneration,
 * someone else's edit) is not sent on an approval given to older words.
 */
export function shownDraftHash(draft: Pick<SalesDraft, "subject" | "body" | "recipient">): string {
  return sha256([draft.recipient, draft.subject ?? "", draft.body].join("\u0000")).slice(0, 24);
}

/** Sends through one connected mailbox, replying in the original thread. */
class MailboxEmailProvider implements EmailProvider {
  readonly name: string;
  sent: SentMail | null = null;

  constructor(
    private readonly deps: ApprovalDeps,
    private readonly accountId: string,
    private readonly replyTo: { externalId: string; threadId: string | null; rfcMessageId: string | null } | null,
    provider: string
  ) {
    this.name = provider;
  }

  readiness() {
    return { ready: true, provider: this.name, explanation: "Mailbox connected.", missing: [] };
  }

  async send(message: { to: string; subject: string; body: string }): Promise<SendResult> {
    try {
      const { client, account } = await mailboxClient(this.deps, this.accountId);
      this.sent = await client.sendReply({
        to: message.to,
        subject: message.subject,
        body: message.body,
        replyTo: this.replyTo ? { ...this.replyTo, references: [] } : null,
        fromEmail: account.accountEmail ?? "",
        fromName: account.displayName,
      });
      return { ok: true, providerMessageId: this.sent.externalId, provider: this.name, error: null };
    } catch (error) {
      return { ok: false, providerMessageId: null, provider: this.name, error: errorMessage(error) };
    }
  }
}

export class ApprovalService {
  private readonly now: () => Date;

  constructor(private readonly deps: ApprovalDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get repos(): Repositories {
    return this.deps.repos;
  }

  private async load(id: string): Promise<SalesDraft | null> {
    return this.repos.sales.drafts.get(id);
  }

  private async log(action: string, detail: string, draft: SalesDraft, level: "info" | "warn" | "error" = "info") {
    await logSalesActivity(this.repos.sales.activity, "owner", action, detail, { subjectType: "draft", subjectId: draft.id, level, now: this.now });
  }

  /**
   * Approves and sends. `body` / `subject` are the owner's edits, if any;
   * `acknowledged` must be true when the draft carries warnings.
   */
  async approveAndSend(
    id: string,
    input: { by: string; body?: string; subject?: string | null; acknowledged?: boolean; shownHash?: string }
  ): Promise<DecisionResult> {
    const draft = await this.load(id);
    if (!draft) return { ok: false, draft: null, message: "That draft no longer exists." };
    if (draft.context.practice || !draft.communicationId) return { ok: false, draft, message: "Practice drafts cannot be sent." };
    if (draft.status === "sent") return { ok: true, draft, message: "Already sent." };
    if (!OPEN.includes(draft.status)) return { ok: false, draft, message: `This draft is ${draft.status.replace(/_/g, " ")} and cannot be sent.` };

    const lead = draft.leadId ? await this.repos.sales.leads.get(draft.leadId) : null;
    if (await this.deps.drafts.isOptedOut(draft.channel, draft.recipient, lead)) {
      await this.reject(id, { by: input.by, reason: "Contact is on the do-not-contact list." });
      return { ok: false, draft, message: `${draft.recipient} is on the do-not-contact list. The draft was cancelled and nothing was sent.` };
    }
    if (input.shownHash && input.shownHash !== shownDraftHash(draft)) {
      return { ok: false, draft, message: "This draft changed since the page was loaded. Read the current version, then approve it." };
    }
    if (draft.warnings.length > 0 && !input.acknowledged) {
      return { ok: false, draft, message: "This draft has warnings. Read them, tick that you checked them, and send again." };
    }

    const body = (input.body ?? draft.body).trim();
    const subject = draft.channel === "email" ? (input.subject ?? draft.subject ?? "").trim() || null : null;
    if (!body) return { ok: false, draft, message: "The message is empty." };
    if (draft.channel === "email" && !subject) return { ok: false, draft, message: "An email needs a subject." };
    const edited = body !== draft.body.trim() || (draft.channel === "email" && subject !== draft.subject);

    // Choose how it goes: the mailbox the customer wrote to, or the configured fallback.
    let provider: MailboxEmailProvider | null = null;
    // First-contact campaign email goes from the owner's own mailbox. The
    // fallback provider (Resend) is for people who already know us, and its
    // terms forbid cold email, so a campaign draft with no mailbox is refused.
    if (draft.channel === "email" && draft.context.campaignId && !draft.mailboxAccountId) {
      return { ok: false, draft, message: "Campaign emails go from your own mailbox. Connect Outlook on the Inbox page; nothing was sent." };
    }
    if (draft.channel === "email" && draft.mailboxAccountId) {
      const account = await this.repos.sales.integrations.get(draft.mailboxAccountId);
      if (!account || account.status !== "connected") {
        return {
          ok: false,
          draft,
          message: `This reply has to go from ${account?.accountEmail ?? "the mailbox the customer wrote to"}, which is not connected. Reconnect it on the Inbox page, then send — it was not sent from another address.`,
        };
      }
      const threadOf = draft.inboundCommunicationId ?? draft.context.replyToCommunicationId ?? null;
      const inboundMeta = threadOf ? await this.repos.sales.messageMeta.get(threadOf) : null;
      provider = new MailboxEmailProvider(
        this.deps,
        account.id,
        inboundMeta?.externalId ? { externalId: inboundMeta.externalId, threadId: inboundMeta.externalThreadId, rfcMessageId: inboundMeta.rfcMessageId } : null,
        account.provider
      );
    }
    const comms = new CommsService({
      repo: this.repos.communications,
      email: provider ?? this.deps.email,
      sms: this.deps.sms,
      now: () => this.now().toISOString(),
    });

    if (edited) await comms.revise(draft.communicationId, { body, subject });
    const approved = await comms.approve(draft.communicationId, input.by);
    if (!approved) return { ok: false, draft, message: "The message record is missing." };
    if (approved.status === "cancelled") return { ok: false, draft, message: "That message was cancelled." };

    const timestamp = this.now().toISOString();
    const outcome = await comms.send(draft.communicationId, { expectedFingerprint: approvalFingerprint(approved) });
    const after: SalesDraft = {
      ...draft,
      body,
      subject,
      updatedAt: timestamp,
      decidedAt: timestamp,
      status: outcome.ok ? "sent" : outcome.communication.status === "failed" ? "send_failed" : "approved",
    };
    await this.repos.sales.drafts.update(after);

    if (!outcome.ok) {
      await this.log("send_failed", `Approved, but not sent to ${draft.recipient}: ${outcome.refusal}`, after, "error");
      return { ok: false, draft: after, message: `Approved, but not sent: ${outcome.refusal}` };
    }

    // Counters: an approval for every technique, and an edit when the owner changed the words.
    for (const technique of draft.techniquesUsed) {
      await this.repos.sales.techniques.incrementPerformance(technique.id, "timesApproved");
      if (edited) await this.repos.sales.techniques.incrementPerformance(technique.id, "timesEdited");
    }
    if (this.deps.queue && !draft.context.practice && meaningfulEdit(draft.originalBody, body)) {
      try {
        await this.deps.queue.enqueue("learn_from_edit", { draftId: draft.id }, { dedupeKey: `learn_edit:${draft.id}` });
      } catch {
        // Learning is a bonus; the message has been sent either way.
      }
    }
    const sent = provider?.sent ?? null;
    // Bookkeeping after the message has gone: a failure here must not report
    // the send as failed (the owner might send it again).
    try {
      const via = provider ? provider.name : `${outcome.communication.provider ?? (draft.channel === "sms" ? "twilio" : "resend")}:outbound`;
      const externalId = sent?.externalId ?? outcome.communication.providerMessageId;
      const clash = externalId ? await this.repos.sales.messageMeta.findByExternal(via, externalId) : null;
      await this.repos.sales.messageMeta.upsert({
        communicationId: draft.communicationId,
        threadKey: draft.threadKey ?? `addr:${draft.recipient}`,
        mailboxAccountId: draft.mailboxAccountId,
        provider: via,
        externalId: clash && clash.communicationId !== draft.communicationId ? null : externalId,
        externalThreadId: sent?.threadId ?? null,
        rfcMessageId: sent?.rfcMessageId ?? null,
        createdAt: timestamp,
      });
    } catch (error) {
      await this.log("send_bookkeeping_failed", `Sent, but the thread record could not be saved: ${errorMessage(error)}`, after, "warn");
    }
    await this.log("draft_sent", `Sent ${edited ? "an edited" : "the"} reply to ${draft.recipientName ?? draft.recipient}${provider ? ` from ${provider.name}` : ""}.`, after);
    return { ok: true, draft: after, message: `Sent to ${draft.recipientName ?? draft.recipient}.` };
  }

  /** Keeps the owner's edits without sending. The draft stays in the inbox. */
  async saveEdits(id: string, input: { by: string; body: string; subject?: string | null }): Promise<DecisionResult> {
    const draft = await this.load(id);
    if (!draft) return { ok: false, draft: null, message: "That draft no longer exists." };
    if (!OPEN.includes(draft.status)) return { ok: false, draft, message: `This draft is ${draft.status.replace(/_/g, " ")}.` };
    const body = input.body.trim();
    if (!body) return { ok: false, draft, message: "The message is empty." };
    const subject = draft.channel === "email" ? (input.subject ?? draft.subject)?.trim() || draft.subject : null;
    if (draft.communicationId) {
      const comms = new CommsService({ repo: this.repos.communications, email: this.deps.email, sms: this.deps.sms, now: () => this.now().toISOString() });
      // Revising drops any approval given earlier: the new words have not been approved.
      await comms.revise(draft.communicationId, { body, subject });
    }
    const after = await this.repos.sales.drafts.update({ ...draft, body, subject, status: "pending", updatedAt: this.now().toISOString() });
    await this.log("draft_saved", `Saved edits to the reply to ${draft.recipientName ?? draft.recipient}.`, after);
    return { ok: true, draft: after, message: "Saved. It is still waiting for you." };
  }

  /**
   * Sends a copy of a draft to the owner's own mailbox, from that mailbox, so
   * they can see exactly how it arrives. Nothing is recorded as sent to the
   * business, and the draft stays as it was, still waiting for approval.
   */
  async sendTestToSelf(id: string, input: { by: string }): Promise<{ ok: boolean; message: string }> {
    const draft = await this.load(id);
    if (!draft) return { ok: false, message: "That draft no longer exists." };
    if (draft.channel !== "email") return { ok: false, message: "Only emails can be sent as a test." };
    const accounts = await this.repos.sales.integrations.list();
    const account =
      (draft.mailboxAccountId ? accounts.find((a) => a.id === draft.mailboxAccountId && a.status === "connected") : undefined) ??
      accounts.find((a) => (a.provider === "outlook" || a.provider === "gmail") && a.status === "connected");
    if (!account || !account.accountEmail) return { ok: false, message: "Connect Outlook on the Inbox page first. The test goes from, and to, your own mailbox." };
    const provider = new MailboxEmailProvider(this.deps, account.id, null, account.provider);
    const result = await provider.send({
      to: account.accountEmail,
      subject: `[Test] ${draft.subject ?? "(no subject)"}`,
      body: `This is a test copy of the email for ${draft.businessName ?? draft.recipient} (${draft.recipient}). It was sent only to you.\n\n----------\n\n${draft.body}`,
    });
    await this.log(
      result.ok ? "test_sent" : "test_failed",
      result.ok ? `Sent a test copy of the email for ${draft.recipient} to ${account.accountEmail}.` : `Test copy could not be sent: ${result.error}`,
      draft,
      result.ok ? "info" : "warn"
    );
    return result.ok
      ? { ok: true, message: `Test sent to ${account.accountEmail}. Check your inbox; the business was not emailed.` }
      : { ok: false, message: `The test could not be sent: ${result.error}` };
  }

  async reject(id: string, input: { by: string; reason?: string }): Promise<DecisionResult> {
    const draft = await this.load(id);
    if (!draft) return { ok: false, draft: null, message: "That draft no longer exists." };
    if (draft.status === "sent") return { ok: false, draft, message: "That reply has already been sent." };
    if (draft.status === "rejected") return { ok: true, draft, message: "Already rejected." };
    const timestamp = this.now().toISOString();
    if (draft.communicationId) {
      const comms = new CommsService({ repo: this.repos.communications, email: this.deps.email, sms: this.deps.sms, now: () => timestamp });
      await comms.cancel(draft.communicationId).catch(() => null);
    }
    const after = await this.repos.sales.drafts.update({
      ...draft,
      status: "rejected",
      feedbackNote: input.reason?.slice(0, 1000) || draft.feedbackNote,
      updatedAt: timestamp,
      decidedAt: timestamp,
    });
    if (!draft.context.practice) {
      for (const technique of draft.techniquesUsed) await this.repos.sales.techniques.incrementPerformance(technique.id, "timesRejected");
    }
    await this.log("draft_rejected", `Rejected the reply to ${draft.recipientName ?? draft.recipient}${input.reason ? `: ${input.reason.slice(0, 160)}` : ""}.`, after);
    return { ok: true, draft: after, message: "Rejected. Nothing was sent." };
  }

  async feedback(id: string, input: { rating: "positive" | "negative"; note?: string }): Promise<DecisionResult> {
    const draft = await this.load(id);
    if (!draft) return { ok: false, draft: null, message: "That draft no longer exists." };
    const after = await this.repos.sales.drafts.update({
      ...draft,
      feedback: input.rating,
      feedbackNote: input.note?.trim().slice(0, 1000) || draft.feedbackNote,
      updatedAt: this.now().toISOString(),
    });
    await this.log("draft_feedback", `Rated the draft for ${draft.recipientName ?? draft.recipient} ${input.rating === "positive" ? "👍" : "👎"}${input.note ? `: ${input.note.slice(0, 160)}` : ""}.`, after);
    return { ok: true, draft: after, message: "Thanks — noted." };
  }
}

