/** Window event that opens the Manager chat and sends it a message. */
export const ASK_MANAGER_EVENT = "manager:ask";

export function askManager(text: string): void {
  window.dispatchEvent(new CustomEvent(ASK_MANAGER_EVENT, { detail: { text } }));
}
