import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * The knowledge base now lives in the Knowledge Library, next to Teach and
 * Review. Old links (and their search filters) keep working.
 */
export default async function KnowledgeRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const keep = new URLSearchParams();
  for (const key of ["q", "category", "notice", "tone"]) {
    const value = params[key];
    if (typeof value === "string") keep.set(key, value);
  }
  const status = typeof params.status === "string" ? params.status : "";
  if (status === "pending_review") redirect("/sales/training/review");
  if (status === "disabled" || status === "rejected") keep.set("view", status);
  else if (status === "") keep.set("view", params.q ? "all" : "active");
  const query = keep.toString();
  redirect(`/sales/training/library${query ? `?${query}` : ""}`);
}
