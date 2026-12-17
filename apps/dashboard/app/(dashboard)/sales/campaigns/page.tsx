import Link from "next/link";
import { DEFAULT_CAMPAIGN_SETTINGS, DEFAULT_VARIANTS, MAX_CAMPAIGN_SIZE, SENDER_ADDRESS_KEY, getIndustries, listMailboxes, type OutreachCampaign } from "@market-outreach/core";
import { Notice } from "../../../../components/sales/Notice";
import { StatusBadge } from "../../../../components/sales/StatusBadge";
import { createCampaignAction, setSenderAddressAction } from "../../../../lib/campaignActions";
import { isDemoMode } from "../../../../lib/demo";
import { getSalesContext, relativeTime } from "../../../../lib/salesData";

export const dynamic = "force-dynamic";
// Creating a campaign reads through the lead list to find who can be emailed.
export const maxDuration = 60;

const STATUS_WORDS: Record<OutreachCampaign["status"], string> = {
  drafting: "writing emails",
  ready: "waiting for you",
  sending: "sending",
  paused: "paused",
  finished: "finished",
  cancelled: "cancelled",
};

async function safe<T>(work: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await work();
  } catch {
    return fallback;
  }
}

/**
 * Email campaigns: write to many leads at once, in versions that are compared.
 * Every email waits for approval; approved emails go out from the owner's own
 * mailbox, spaced through the day.
 */
export default async function CampaignsPage({ searchParams }: { searchParams: Promise<{ notice?: string; tone?: string }> }) {
  const params = await searchParams;
  const ctx = await getSalesContext();
  const [campaigns, mailboxes, address, ai, cities] = await Promise.all([
    safe(() => ctx.repos.sales.campaigns.list({ limit: 50 }), [] as OutreachCampaign[]),
    safe(() => listMailboxes(ctx.repos), []),
    safe(async () => ((await ctx.repos.settings.get(SENDER_ADDRESS_KEY)) ?? "").trim(), ""),
    ctx.gateway.status(),
    safe(() => ctx.repos.leads.groupCount("city", { hasEmail: true, minScore: 50 }), []),
  ]);
  const progress = await Promise.all(campaigns.map((c) => safe(() => ctx.campaigns.progress(c.id), null)));
  const mailbox = mailboxes.find((m) => (m.provider === "outlook" || m.provider === "gmail") && m.status === "connected") ?? null;
  const industries = getIndustries().filter((i) => i.active);
  const topCities = cities.filter((c) => c.value).sort((a, b) => b.count - a.count).slice(0, 40);
  const disabled = isDemoMode;

  const checks = [
    { done: Boolean(mailbox), text: mailbox ? `Sending from ${mailbox.accountEmail}` : "Connect Outlook on the Inbox page, so emails go from your own address", href: "/sales/inbox" },
    { done: Boolean(address), text: address ? "Postal address set for the footer" : "Add your postal address below (US law requires one in every sales email)", href: "#address" },
    { done: ai.llmReady, text: ai.llmReady ? "AI connected to write the emails" : "Connect an AI model so the emails can be written", href: "/settings" },
  ];

  return (
    <div>
      <div className="page-header">
        <h1>Email campaigns</h1>
        <p>
          Write to your best leads in two or three versions, approve them, and see which version gets the most interest.
          Nothing is sent until you approve it.
        </p>
      </div>
      <Notice notice={params.notice} tone={params.tone} />

      <section className="panel">
        <h2>Before emails can go out</h2>
        <ul className="campaign-checks">
          {checks.map((c) => (
            <li key={c.text} className={c.done ? "done" : ""}>
              <span className="campaign-check-mark" aria-hidden="true">{c.done ? "✓" : ""}</span>
              {c.done ? c.text : <Link href={c.href}>{c.text}</Link>}
            </li>
          ))}
        </ul>
        <p className="muted" style={{ marginBottom: 0 }}>
          You can create a campaign and approve emails before these are done. Approved emails wait until everything is ready.
        </p>
      </section>

      <section className="panel">
        <h2>Your campaigns</h2>
        {campaigns.length === 0 ? (
          <p className="muted">None yet. Start one below, or tell the AI Manager &ldquo;email my top 50 leads&rdquo;.</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th>Status</th>
                  <th>Written</th>
                  <th>Waiting for you</th>
                  <th>Sent</th>
                  <th>Started</th>
                </tr>
              </thead>
              <tbody>
                {campaigns.map((c, i) => {
                  const p = progress[i];
                  return (
                    <tr key={c.id}>
                      <td>
                        <Link href={`/sales/campaigns/${c.id}`}>{c.name}</Link>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {c.variants.length} version{c.variants.length === 1 ? "" : "s"}
                          {c.round > 1 ? ` · round ${c.round}` : ""}
                        </div>
                      </td>
                      <td>
                        <StatusBadge status={c.status === "ready" ? "awaiting_approval" : c.status === "drafting" ? "running" : c.status} />
                        <span className="sr-only">{STATUS_WORDS[c.status]}</span>
                      </td>
                      <td>{p ? `${p.written} of ${p.planned}` : "—"}</td>
                      <td>{p ? p.waiting : "—"}</td>
                      <td>{p ? p.sent : "—"}</td>
                      <td>{relativeTime(c.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel" id="new">
        <h2>New campaign</h2>
        <form action={createCampaignAction} className="campaign-form">
          <fieldset disabled={disabled}>
            <div className="form-grid">
              <label className="field-label">
                Name (optional)
                <input name="name" placeholder="e.g. Miami salons, December" maxLength={120} />
              </label>
              <label className="field-label">
                How many businesses
                <input name="size" type="number" min={1} max={MAX_CAMPAIGN_SIZE} defaultValue={50} required />
              </label>
              <label className="field-label">
                Type of business
                <select name="industry" defaultValue="">
                  <option value="">Any</option>
                  {industries.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field-label">
                City
                <select name="city" defaultValue="">
                  <option value="">Any</option>
                  {topCities.map((c) => (
                    <option key={c.value!} value={c.value!}>
                      {c.value} ({c.count.toLocaleString()})
                    </option>
                  ))}
                </select>
              </label>
              <label className="field-label">
                Lowest score
                <input name="minScore" type="number" min={0} max={100} placeholder="e.g. 70" />
              </label>
            </div>
            <p className="muted">
              The highest-scoring leads with an email address go first. Anyone already contacted, or who said stop, is skipped.
            </p>

            <h3>Versions to compare</h3>
            <p className="muted">Each business gets one version at random. Leave a version blank to test fewer.</p>
            {DEFAULT_VARIANTS.map((v, i) => (
              <div key={v.key} className="campaign-variant-input">
                <label className="field-label">
                  Version {v.key} name
                  <input name={`variant${i}Name`} defaultValue={v.name} maxLength={80} />
                </label>
                <label className="field-label">
                  How it should approach them
                  <textarea name={`variant${i}Approach`} defaultValue={v.approach} rows={2} maxLength={1500} />
                </label>
              </div>
            ))}

            <details className="campaign-settings">
              <summary>Sending settings</summary>
              <div className="form-grid">
                <label className="field-label">
                  Most emails a day
                  <input name="dailyLimit" type="number" min={1} max={200} defaultValue={DEFAULT_CAMPAIGN_SETTINGS.dailyLimit} />
                </label>
                <label className="field-label">
                  Start hour (Eastern)
                  <input name="startHour" type="number" min={0} max={23} defaultValue={DEFAULT_CAMPAIGN_SETTINGS.startHour} />
                </label>
                <label className="field-label">
                  End hour (Eastern)
                  <input name="endHour" type="number" min={1} max={24} defaultValue={DEFAULT_CAMPAIGN_SETTINGS.endHour} />
                </label>
                <label className="checkbox-label">
                  <input name="weekdaysOnly" type="checkbox" defaultChecked /> Weekdays only
                </label>
                <label className="checkbox-label">
                  <input name="followUp" type="checkbox" defaultChecked /> Write one follow-up if there is no reply
                </label>
                <label className="field-label">
                  Follow up after (days)
                  <input name="followUpDays" type="number" min={1} max={30} defaultValue={DEFAULT_CAMPAIGN_SETTINGS.followUpDays ?? 4} />
                </label>
              </div>
              <p className="muted">Emails are spread through these hours. Follow-ups also wait for your approval.</p>
            </details>

            <button type="submit" className="btn btn-primary">
              Write the emails
            </button>
            <p className="muted" style={{ marginTop: 8 }}>
              Writing takes a few minutes in the background and uses AI budget. You&rsquo;ll approve each email, or all at once, before anything is sent.
            </p>
          </fieldset>
        </form>
      </section>

      <section className="panel" id="address">
        <h2>Postal address for the footer</h2>
        <p className="muted">
          Every campaign email ends with this address and a line saying how to stop getting emails. US law (CAN-SPAM) requires both. A PO box is fine.
        </p>
        <form action={setSenderAddressAction} className="inline-form">
          <fieldset disabled={disabled} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input name="address" defaultValue={address} placeholder="Travers Group LLC, 123 Example St, City, State ZIP" style={{ flex: 1, minWidth: 260 }} maxLength={300} />
            <button type="submit" className="btn">
              Save
            </button>
          </fieldset>
        </form>
      </section>
    </div>
  );
}
