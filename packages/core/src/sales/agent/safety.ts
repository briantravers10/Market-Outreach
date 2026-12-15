/**
 * Deterministic checks around the AI Sales Agent.
 *
 * The model is asked to respect opt-outs and to state only approved facts.
 * These checks do not trust that it did: an opt-out phrase is caught by rule
 * before any model is called, and every figure, offer and claim in a draft is
 * checked against the product knowledge and the conversation afterwards.
 */

/** Carrier-standard SMS keywords. A message that is only one of these is an opt-out, full stop. */
const SMS_STOP_WORDS = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "optout", "opt-out", "revoke"]);

const OPT_OUT_PATTERNS: RegExp[] = [
  /\bunsubscribe\b/i,
  /\bopt(?:\s|-)?out\b/i,
  /\bremove (?:me|us|my (?:email|number|details))\b/i,
  /\btake (?:me|us) off\b/i,
  /\b(?:do not|don'?t|dont|never) (?:contact|email|e-mail|text|message|call|reach out to) (?:me|us)\b/i,
  /\bstop (?:contacting|emailing|e-mailing|texting|messaging|calling|sending)\b/i,
  /\bno (?:more|further) (?:emails|e-mails|texts|messages|contact)\b/i,
  /\bleave (?:me|us) alone\b/i,
  /\b(?:this is|that's|thats) spam\b/i,
  /\breport(?:ing)? (?:you|this) (?:as|for) spam\b/i,
];

export interface OptOutDetection {
  optOut: boolean;
  /** The words that triggered it, for the record. */
  evidence: string | null;
}

/** Only the customer's own new words count; quoted earlier messages are ignored. */
export function stripQuotedReply(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (/^On .{4,200}wrote:\s*$/.test(line.trim())) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())) break;
    if (/^From:\s.+/i.test(line.trim()) && out.length > 0) break;
    if (line.trim().startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

export function detectOptOut(text: string, channel: "email" | "sms"): OptOutDetection {
  const own = stripQuotedReply(text);
  const bare = own.trim().toLowerCase().replace(/[.!\s]+$/g, "");
  if (channel === "sms" && SMS_STOP_WORDS.has(bare)) return { optOut: true, evidence: own.trim() };
  if (channel === "email" && (bare === "unsubscribe" || bare === "stop")) return { optOut: true, evidence: own.trim() };
  for (const pattern of OPT_OUT_PATTERNS) {
    const match = pattern.exec(own);
    if (match) return { optOut: true, evidence: match[0] };
  }
  return { optOut: false, evidence: null };
}

// ---------------------------------------------------------------------------
// Grounding
// ---------------------------------------------------------------------------

const FIGURE = /(?:[$£€]\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:k|m|\/mo|\/month|per month|a month|\/yr|per year))?|\b\d+(?:\.\d+)?\s?%|\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|bucks|days?|weeks?|months?|years?|minutes?|mins?|hours?|hrs?|locations?|users?|seats?|staff|bookings?|appointments?|clients?|customers?)\b)/gi;

const TIME_OF_DAY = /\b(?:[01]?\d(?::[0-5]\d)?\s?(?:am|pm)|(?:[01]?\d|2[0-3]):[0-5]\d)\b/gi;

const OFFER_WORDS = /\b(discount(?:ed)?|\d+\s?% off|free (?:trial|month|months|setup|set-up|onboarding|migration|for)|waive[ds]?|refund|money[- ]back|guarantee[ds]?|no[- ]contract|cancel anytime|lifetime|price (?:lock|match)|promo(?:tion)?|coupon|special (?:offer|price|pricing|deal))\b/gi;

function normalizeFigure(figure: string): string {
  return figure.toLowerCase().replace(/[,\s]/g, "").replace(/dollars|bucks/, "");
}

function figuresIn(text: string): string[] {
  return [...text.matchAll(FIGURE)].map((m) => m[0].trim());
}

function numericCore(figure: string): string | null {
  const match = /\d[\d,]*(?:\.\d+)?/.exec(figure);
  return match ? match[0].replace(/,/g, "") : null;
}

export interface GroundingInput {
  draft: string;
  /** Approved product knowledge given to the model. */
  factsText: string;
  /** Approved offers and claims sections, which are what may promise anything. */
  offersText: string;
  /** The customer's message and earlier messages: figures they used can be repeated back. */
  conversationText: string;
  claims: Array<{ claim: string; factId: string | null }>;
  channel: "email" | "sms";
}

export interface GroundingResult {
  ok: boolean;
  problems: string[];
}

/**
 * Finds figures, offers, times and claims in a draft that nothing approved
 * supports. A figure counts as supported when the same number appears in the
 * product facts or in the conversation (so "you mentioned 20 no-shows" is fine).
 */
export function checkGrounding(input: GroundingInput): GroundingResult {
  const problems: string[] = [];
  const supportText = `${input.factsText}\n${input.conversationText}`.toLowerCase();
  const supportNumbers = new Set([...supportText.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replace(/,/g, "")));
  const supportFigures = new Set(figuresIn(supportText).map(normalizeFigure));

  const seen = new Set<string>();
  for (const figure of figuresIn(input.draft)) {
    const key = normalizeFigure(figure);
    if (seen.has(key)) continue;
    seen.add(key);
    const core = numericCore(figure);
    const isMoney = /[$£€]|dollars|bucks/i.test(figure);
    const supported = supportFigures.has(key) || (!isMoney && core !== null && supportNumbers.has(core)) || (isMoney && core !== null && new RegExp(`[$£€]\\s?${core.replace(".", "\\.")}\\b`).test(supportText.replace(/,/g, "")));
    if (!supported) problems.push(`States “${figure}”, which is not in the product knowledge or the conversation.`);
  }

  for (const match of input.draft.matchAll(TIME_OF_DAY)) {
    if (!input.conversationText.toLowerCase().includes(match[0].toLowerCase()) && !input.factsText.toLowerCase().includes(match[0].toLowerCase())) {
      problems.push(`Proposes a specific time (“${match[0]}”) that nobody has offered. Check your calendar before sending, or ask them for a time.`);
      break;
    }
  }

  const offersLower = input.offersText.toLowerCase();
  const offersSeen = new Set<string>();
  for (const match of input.draft.matchAll(OFFER_WORDS)) {
    const word = match[0].toLowerCase();
    if (offersSeen.has(word)) continue;
    offersSeen.add(word);
    const stem = word.replace(/(?:ed|s|d)$/, "");
    if (!offersLower.includes(stem)) problems.push(`Mentions “${match[0]}”, which is not an approved offer or claim.`);
  }

  for (const claim of input.claims) {
    if (!claim.factId) problems.push(`Makes a claim with no supporting product fact: “${claim.claim.slice(0, 160)}”.`);
  }

  if (input.channel === "sms" && input.draft.length > 480) problems.push(`Long for a text (${input.draft.length} characters, about ${Math.ceil(input.draft.length / 153)} messages).`);
  return { ok: problems.length === 0, problems };
}
