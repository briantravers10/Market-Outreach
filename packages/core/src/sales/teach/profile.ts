/**
 * Who the assistant works for. Every prompt that needs to know the business
 * reads it from here, so the teach / review / library loop can be reused for
 * another product by passing a different profile instead of editing prompts.
 */
export interface AssistantProfile {
  /** The product or business the assistant sells for. */
  businessName: string;
  /** One or two sentences: what it is and who buys it. */
  businessDescription: string;
}

export const TRELLIS_PROFILE: AssistantProfile = {
  businessName: "Trellis",
  businessDescription:
    "Trellis is a booking and scheduling platform sold to local service businesses (salons, barbers, spas, beauty and wellness professionals and similar). Sales happen mostly by email and text message.",
};
