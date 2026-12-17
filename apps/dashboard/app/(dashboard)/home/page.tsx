import Link from "next/link";
import { listMailboxes } from "@market-outreach/core";
import { getIntegrationStatus, getRepos } from "../../../lib/data";
import { getSalesContext } from "../../../lib/salesData";
import { getCurrentUser } from "../../../lib/authActions";
import { AskManagerBox } from "../../../components/manager/AskManagerBox";

export const dynamic = "force-dynamic";

interface Todo {
  count: number;
  text: string;
  detail: string;
  href: string;
  action: string;
}

/** Never lets one slow or failing count blank the whole page. */
async function safe<T>(work: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await work();
  } catch {
    return fallback;
  }
}

/**
 * Home: the one page that answers "what should I do now?".
 *
 * Everything here is a count of real work waiting, each with one button that
 * goes straight to it. The rest of the app is reachable from the six menu
 * sections; this page only points.
 */
export default async function HomePage() {
  const repos = getRepos();
  const user = await getCurrentUser();
  const integrations = getIntegrationStatus();
  const ctx = await safe(() => getSalesContext(), null);
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();

  const [draftsWaiting, lessonsToReview, managerAsks, stats, sentThisWeek, ai, mailboxes, campaignWaiting] = await Promise.all([
    safe(() => repos.sales.drafts.count({ status: ["pending", "approved", "send_failed"], campaign: "exclude" }), 0),
    safe(() => repos.sales.techniques.count({ status: "pending_review" }), 0),
    safe(async () => (await repos.managerActions.list({ status: "pending_approval", limit: 50 })).length, 0),
    safe(() => repos.leads.summaryStats(), null),
    safe(() => repos.sales.drafts.count({ status: "sent", since: weekAgo }), 0),
    safe(async () => (ctx ? await ctx.gateway.status() : null), null),
    safe(() => listMailboxes(repos), []),
    safe(async () => {
      if (!ctx) return 0;
      const open = await repos.sales.campaigns.list({ status: ["drafting", "ready", "sending", "paused"], limit: 20 });
      const counts = await Promise.all(open.map((c) => ctx.campaigns.progress(c.id).then((p) => p.waiting)));
      return counts.reduce((a, b) => a + b, 0);
    }, 0),
  ]);

  const todos: Todo[] = [
    {
      count: draftsWaiting,
      text: draftsWaiting === 1 ? "reply is ready for you to check" : "replies are ready for you to check",
      detail: "The AI drafted these. Nothing is sent until you approve.",
      href: "/sales/inbox",
      action: "Review",
    },
    {
      count: campaignWaiting,
      text: campaignWaiting === 1 ? "campaign email is ready for you to approve" : "campaign emails are ready for you to approve",
      detail: "New outreach the AI wrote. Approve them one by one or all at once.",
      href: "/sales/campaigns",
      action: "Review",
    },
    {
      count: managerAsks,
      text: managerAsks === 1 ? "thing the Manager wants to do" : "things the Manager wants to do",
      detail: "Such as sending an email. Open the Manager chat (round button, bottom right) to approve or decline.",
      href: "/manager",
      action: "Open",
    },
    {
      count: lessonsToReview,
      text: lessonsToReview === 1 ? "new sales lesson to check" : "new sales lessons to check",
      detail: "Learned from what you taught it. Approve the ones that sound like you.",
      href: "/sales/training/review",
      action: "Check",
    },
  ].filter((t) => t.count > 0);

  const outlook = mailboxes.find((m) => m.status === "connected");
  const setup = [
    {
      done: integrations.email.ready,
      text: "Outreach email",
      detail: integrations.email.ready ? `Sending as ${process.env.RESEND_FROM_EMAIL ?? "your verified address"}` : "Not connected yet",
      href: "/outreach",
    },
    {
      done: Boolean(outlook),
      text: "Your inbox (Outlook or Gmail)",
      detail: outlook ? `Reading ${outlook.accountEmail ?? "your mailbox"}` : "Connect it so the AI sees customer replies",
      href: "/sales/inbox",
    },
    {
      done: Boolean(ai?.llmReady),
      text: "AI connected",
      detail: ai?.llmReady ? "Ready" : "Needs an AI key in the site settings",
      href: "/sales/training/sources",
    },
    {
      done: Boolean(ai && ai.capMicros > 0),
      text: "AI budget",
      detail:
        ai && ai.capMicros > 0
          ? `$${(ai.remainingMicros / 1_000_000).toFixed(2)} left this month`
          : "Set to $0, so nothing is learned yet. Set a monthly budget.",
      href: "/sales/training/sources",
    },
    {
      done: integrations.crm.live,
      text: "Pipedrive",
      detail: integrations.crm.live ? "Leads you push go to your CRM" : "Practice mode",
      href: "/crm",
    },
  ];
  const setupLeft = setup.filter((s) => !s.done).length;
  const name = user?.email ? user.email.split("@")[0].split(/[._]/)[0] : null;

  return (
    <div className="home">
      <div className="page-header">
        <h1>{name ? `Welcome back, ${name.charAt(0).toUpperCase()}${name.slice(1)}` : "Welcome back"}</h1>
        <p>Here is what needs you today. Everything else is in the menu on the left.</p>
      </div>

      <AskManagerBox />

      <section className="panel home-todos">
        <h2>Needs you</h2>
        {todos.length === 0 ? (
          <p className="home-clear">You&rsquo;re all caught up. Nothing is waiting for you.</p>
        ) : (
          <ul className="home-todo-list">
            {todos.map((t) => (
              <li key={t.href} className="home-todo">
                <span className="home-todo-count">{t.count}</span>
                <span className="home-todo-text">
                  <strong>{t.text}</strong>
                  <span className="muted">{t.detail}</span>
                </span>
                <Link className="btn btn-primary" href={t.href}>
                  {t.action}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="home-stats">
        <Link className="home-stat" href="/leads">
          <span className="home-stat-value">{stats ? stats.total.toLocaleString() : "—"}</span>
          <span className="home-stat-label">Businesses found</span>
        </Link>
        <Link className="home-stat" href="/high-priority">
          <span className="home-stat-value">{stats ? stats.highPriority.toLocaleString() : "—"}</span>
          <span className="home-stat-label">Best leads</span>
        </Link>
        <Link className="home-stat" href="/sales/inbox">
          <span className="home-stat-value">{sentThisWeek}</span>
          <span className="home-stat-label">Replies sent this week</span>
        </Link>
      </div>

      <section className="panel">
        <h2>What do you want to do?</h2>
        <div className="home-actions">
          <Link className="home-action" href="/campaigns">
            <strong>Find new businesses</strong>
            <span>Pick a city and a type of business and the team researches them for you.</span>
          </Link>
          <Link className="home-action" href="/high-priority">
            <strong>See the best leads</strong>
            <span>The businesses most likely to want Trellis, ready to contact.</span>
          </Link>
          <Link className="home-action" href="/sales/training">
            <strong>Teach your AI</strong>
            <span>Paste a sales video, a script or a tip. It learns how you sell.</span>
          </Link>
          <Link className="home-action" href="/sales/inbox">
            <strong>Check your inbox</strong>
            <span>Replies from businesses, and emails the AI wrote that are waiting for your OK.</span>
          </Link>
        </div>
      </section>

      <section className="panel">
        <h2>
          Setup {setupLeft > 0 ? <small>{setupLeft} left</small> : <small>all done</small>}
        </h2>
        <ul className="home-setup">
          {setup.map((s) => (
            <li key={s.text}>
              <span className={`home-check ${s.done ? "done" : ""}`} aria-hidden="true">
                {s.done ? "✓" : ""}
              </span>
              <span className="home-setup-text">
                <strong>{s.text}</strong>
                <span className="muted">{s.detail}</span>
              </span>
              {!s.done && (
                <Link className="btn btn-small" href={s.href}>
                  Set up
                </Link>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
