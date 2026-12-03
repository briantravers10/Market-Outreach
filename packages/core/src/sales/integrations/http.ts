/** The smallest HTTP surface the integrations need, so tests can stub it without a network. */
export type SalesHttpTransport = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string }
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const fetchTransport: SalesHttpTransport = async (url, init) => {
  const response = await fetch(url, { method: init.method, headers: init.headers, body: init.body, redirect: "manual" });
  return { ok: response.ok, status: response.status, text: () => response.text() };
};

export function formBody(values: Record<string, string>): string {
  return new URLSearchParams(values).toString();
}
