"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { tabFor } from "./navSections";
import type { NavCounts } from "./Sidebar";

/**
 * The pages inside the current section, as tabs above the page.
 *
 * Rendered once in the layout, so every page gets the same wayfinding without
 * each one having to know which section it lives in.
 */
export function SectionTabs({ counts }: { counts?: NavCounts }) {
  const pathname = usePathname() ?? "";
  const match = tabFor(pathname);
  if (!match || match.section.tabs.length < 2) return null;
  const { section, tab } = match;

  return (
    <div className="section-tabs-wrap">
      <div className="section-title">{section.label}</div>
      <nav className="section-tabs" aria-label={`${section.label} pages`}>
        {section.tabs.map((t) => {
          const active = tab?.href === t.href;
          return (
            <Link
              key={t.href}
              href={t.href}
              aria-current={active ? "page" : undefined}
              className={`section-tab ${active ? "active" : ""}`}
            >
              {t.label}
              {t.count && counts && counts[t.count] > 0 ? (
                <span className="section-tab-count">{counts[t.count] > 99 ? "99+" : counts[t.count]}</span>
              ) : null}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
