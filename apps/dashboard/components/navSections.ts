/**
 * The whole app in six places.
 *
 * Every page still exists; each one now belongs to exactly one section, and
 * the section shows its pages as tabs across the top. The sidebar only ever
 * lists the six sections, so there is one obvious place to look for anything.
 */

export type SectionIcon = "home" | "search" | "inbox" | "deals" | "spark" | "manager" | "gear";

export interface SectionTab {
  href: string;
  label: string;
  /** Other paths that count as this tab (sub-pages, older addresses). */
  also?: string[];
  /** Shows a count from NavCounts beside the label when above zero. */
  count?: "lessonsToReview" | "draftsWaiting";
}

export interface NavSection {
  id: "home" | "find" | "inbox" | "deals" | "teach" | "manager" | "settings";
  label: string;
  hint: string;
  href: string;
  icon: SectionIcon;
  tabs: SectionTab[];
}

export const NAV_SECTIONS: NavSection[] = [
  {
    id: "home",
    label: "Home",
    hint: "What needs you today",
    href: "/home",
    icon: "home",
    tabs: [],
  },
  {
    id: "find",
    label: "Find leads",
    hint: "Businesses worth contacting",
    href: "/leads",
    icon: "search",
    tabs: [
      { href: "/leads", label: "All leads" },
      { href: "/high-priority", label: "Best leads" },
      { href: "/campaigns", label: "Searches" },
      { href: "/import", label: "Import" },
      { href: "/queue", label: "Research progress" },
    ],
  },
  {
    id: "inbox",
    label: "Inbox",
    hint: "Replies and emails to approve",
    href: "/sales/inbox",
    icon: "inbox",
    tabs: [
      { href: "/sales/inbox", label: "Replies & drafts" },
      { href: "/sales/campaigns", label: "Campaigns" },
      { href: "/outreach", label: "Email & SMS setup" },
    ],
  },
  {
    id: "deals",
    label: "Deals",
    hint: "Your sales pipeline",
    href: "/pipeline",
    icon: "deals",
    tabs: [
      { href: "/pipeline", label: "Pipeline" },
      { href: "/crm", label: "Pipedrive" },
    ],
  },
  {
    id: "teach",
    label: "Teach AI",
    hint: "How your AI sells",
    href: "/sales/training",
    icon: "spark",
    tabs: [
      { href: "/sales/training", label: "Teach" },
      { href: "/sales/training/review", label: "Review", count: "lessonsToReview" },
      { href: "/sales/training/library", label: "Library", also: ["/sales/knowledge"] },
      { href: "/sales/product", label: "Product facts" },
      { href: "/sales/agent", label: "How it replies" },
      { href: "/sales/analytics", label: "Results" },
      { href: "/sales/instagram", label: "Instagram" },
    ],
  },
  {
    id: "manager",
    label: "AI Manager",
    hint: "Give directions, see what it did",
    href: "/manager",
    icon: "manager",
    tabs: [
      { href: "/manager", label: "Overview" },
      { href: "/manager/instructions", label: "Instructions" },
      { href: "/manager/activity", label: "Activity" },
      { href: "/manager/employees", label: "Employees" },
      { href: "/manager/reports", label: "Reports", also: ["/reports"] },
      { href: "/manager/scheduled", label: "Scheduled" },
      { href: "/manager/memory", label: "Memory" },
    ],
  },
  {
    id: "settings",
    label: "Settings",
    hint: "Connections, team and costs",
    href: "/settings",
    icon: "gear",
    tabs: [
      { href: "/settings", label: "General" },
      { href: "/team", label: "AI team" },
      { href: "/overview", label: "Numbers" },
      { href: "/analytics", label: "Analytics" },
      { href: "/spend", label: "Spend" },
    ],
  },
];

function under(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Which tab a path belongs to, preferring the most specific match. */
export function tabFor(pathname: string): { section: NavSection; tab: SectionTab | null } | null {
  let best: { section: NavSection; tab: SectionTab | null; length: number } | null = null;
  for (const section of NAV_SECTIONS) {
    if (section.tabs.length === 0 && under(pathname, section.href)) {
      if (!best || section.href.length > best.length) best = { section, tab: null, length: section.href.length };
    }
    for (const tab of section.tabs) {
      for (const href of [tab.href, ...(tab.also ?? [])]) {
        if (under(pathname, href) && (!best || href.length > best.length)) best = { section, tab, length: href.length };
      }
    }
  }
  return best ? { section: best.section, tab: best.tab } : null;
}
