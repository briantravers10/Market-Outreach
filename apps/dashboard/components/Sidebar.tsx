"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { NAV_SECTIONS, tabFor, type NavSection } from "./navSections";

/**
 * Line icons, drawn inline so the nav needs no icon library or asset request.
 * Each is a 20x20 path set that inherits currentColor.
 */
const ICONS = {
  home: "M3.5 9 10 3.5 16.5 9v7.5h-4.5v-5h-4v5H3.5V9Z",
  search: "M9 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12ZM17 17l-3.75-3.75",
  deals: "M3.5 6.5h13v10h-13zM7.5 6.5V4.5h5v2M3.5 11h13",
  chat: "M4 5h12v8H8l-4 3V5Z",
  grid: "M3.5 3.5h5v5h-5zM11.5 3.5h5v5h-5zM3.5 11.5h5v5h-5zM11.5 11.5h5v5h-5z",
  users: "M7.5 9a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM2.5 16.5c0-2.8 2.2-4.5 5-4.5s5 1.7 5 4.5M13.5 4a2.5 2.5 0 0 1 0 5M14.5 12.2c1.8.4 3 1.9 3 4.3",
  flag: "M5 17V3.5M5 4h9l-2 3.5 2 3.5H5",
  list: "M7 5h10M7 10h10M7 15h10M3.5 5h.01M3.5 10h.01M3.5 15h.01",
  columns: "M3.5 3.5h4v13h-4zM9.5 3.5h4v9h-4zM15.5 3.5h1v6h-1z",
  upload: "M10 13V3.5M6.5 7 10 3.5 13.5 7M3.5 13v3.5h13V13",
  spark: "M10 2.5v4M10 13.5v4M2.5 10h4M13.5 10h4M5 5l2.5 2.5M12.5 12.5 15 15M15 5l-2.5 2.5M7.5 12.5 5 15",
  bot: "M4.5 7.5h11v8h-11zM10 4.5v3M7.5 11h.01M12.5 11h.01M2.5 10.5v2M17.5 10.5v2",
  inbox: "M3 11.5 5 4.5h10l2 7v4.5H3v-4.5ZM3 11.5h4.5l1 2h3l1-2H17",
  chart: "M3.5 16.5h13M5.5 13.5v-4M9.5 13.5v-8M13.5 13.5v-6",
  box: "M10 2.5 16.5 6v8L10 17.5 3.5 14V6L10 2.5ZM3.5 6 10 9.5 16.5 6M10 9.5v8",
  link: "M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-1 1M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l1-1",
  send: "M17 3 9 11M17 3l-5 14-3-6-6-3 14-5Z",
  trend: "M3 14.5 7.5 10l3 3L17 6.5M12.5 6.5H17V11",
  coin: "M10 17a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM12.5 7.5c-.4-.8-1.3-1.3-2.5-1.3-1.5 0-2.5.8-2.5 1.9 0 2.6 5 1.3 5 3.9 0 1.1-1 1.9-2.5 1.9-1.2 0-2.1-.5-2.5-1.3M10 5v1.2M10 13.8V15",
  gear: "M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4",
} as const;

type IconName = keyof typeof ICONS;

function NavIcon({ name }: { name: IconName }) {
  return (
    <svg className="sidebar-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path d={ICONS[name]} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}


/** Kept for the layout's call; the tags now live on Home and in Settings. */
export interface IntegrationTags {
  crm: { live: boolean; tag: string; explanation: string };
  outreachTag: string;
  outreachLive: boolean;
}

/** Things waiting for the owner, shown as a count beside the section they live in. */
export interface NavCounts {
  lessonsToReview: number;
  draftsWaiting: number;
}

const ICON_FOR: Record<NavSection["icon"], IconName> = {
  home: "home",
  search: "search",
  inbox: "inbox",
  deals: "deals",
  spark: "spark",
  manager: "users",
  gear: "gear",
};

/**
 * A column on a laptop, a header with a menu button on a phone.
 *
 * Six destinations and nothing else. Each section's own pages appear as tabs
 * at the top of the page, so the menu never has to explain the whole app.
 */
export function Sidebar({
  userEmail,
  counts,
}: {
  userEmail: string | null;
  integrations?: IntegrationTags;
  counts: NavCounts;
}) {
  const pathname = usePathname() ?? "";
  const [open, setOpen] = useState(false);
  const navId = useId();
  const current = tabFor(pathname)?.section.id;

  const badges: Partial<Record<NavSection["id"], { count: number; label: string }>> = {
    inbox: { count: counts.draftsWaiting, label: "drafts waiting for you" },
    teach: { count: counts.lessonsToReview, label: "lessons waiting for review" },
  };

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const close = () => setOpen(false);
  const userName = userEmail ? userEmail.split("@")[0] : null;

  return (
    <nav className="sidebar" data-open={open ? "true" : "false"} aria-label="Main">
      <div className="sidebar-brand">
        <Link href="/home" className="sidebar-brand-link" onClick={close}>
          <span className="sidebar-logo" aria-hidden="true">MO</span>
          <span className="sidebar-brand-text">
            <span className="sidebar-brand-name">Market Outreach</span>
            <span className="sidebar-brand-sub">Prospecting &amp; sales</span>
          </span>
        </Link>
        <button
          type="button"
          className="nav-toggle"
          aria-expanded={open}
          aria-controls={navId}
          aria-label={open ? "Close menu" : "Open menu"}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="nav-toggle-bars" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span className="nav-toggle-text">{open ? "Close" : "Menu"}</span>
        </button>
      </div>

      <div className="sidebar-panel" id={navId}>
        <div className="sidebar-groups sidebar-simple">
          {NAV_SECTIONS.map((section) => {
            const active = current === section.id;
            const badge = badges[section.id];
            return (
              <Link
                key={section.id}
                href={section.href}
                onClick={close}
                aria-current={active ? "page" : undefined}
                className={`sidebar-link sidebar-link-big ${active ? "active" : ""}`}
              >
                <NavIcon name={ICON_FOR[section.icon]} />
                <span className="sidebar-label-stack">
                  <span className="sidebar-label">{section.label}</span>
                  <span className="sidebar-hint">{section.hint}</span>
                </span>
                {badge && badge.count > 0 ? (
                  <span className="sidebar-badge" aria-label={`${badge.count} ${badge.label}`}>
                    {badge.count > 99 ? "99+" : badge.count}
                  </span>
                ) : null}
              </Link>
            );
          })}
        </div>

        {userEmail && (
          <div className="sidebar-foot">
            <div className="sidebar-user" title={userEmail}>
              <span className="sidebar-user-name">{userName}</span>
              <span className="sidebar-user-email">{userEmail}</span>
            </div>
            <form action="/api/logout" method="post">
              <button type="submit" className="sidebar-signout">Sign out</button>
            </form>
          </div>
        )}
      </div>
    </nav>
  );
}
