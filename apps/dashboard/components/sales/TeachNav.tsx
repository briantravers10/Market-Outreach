import Link from "next/link";

/** Teach · Review · Library — the three steps of training, with what is waiting. */
export function TeachNav({ active, pending }: { active: "teach" | "review" | "library"; pending: number }) {
  const tabs = [
    { key: "teach", href: "/sales/training", label: "Teach" },
    { key: "review", href: "/sales/training/review", label: "Review", count: pending },
    { key: "library", href: "/sales/training/library", label: "Library" },
  ] as const;
  return (
    <nav className="teach-tabs" aria-label="Sales AI training">
      {tabs.map((tab) => (
        <Link key={tab.key} href={tab.href} className={`teach-tab${tab.key === active ? " active" : ""}`} aria-current={tab.key === active ? "page" : undefined}>
          {tab.label}
          {"count" in tab && tab.count > 0 && <span className="teach-tab-count">{tab.count}</span>}
        </Link>
      ))}
    </nav>
  );
}
