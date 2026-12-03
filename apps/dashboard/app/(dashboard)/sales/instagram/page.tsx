import Link from "next/link";
import { META_SCOPES, getInstagramAccount } from "@market-outreach/core";
import { Notice } from "../../../../components/sales/Notice";
import { StatusBadge } from "../../../../components/sales/StatusBadge";
import { isDemoMode } from "../../../../lib/demo";
import { disconnectInstagramAction } from "../../../../lib/salesActions";
import { getSalesContext, relativeTime } from "../../../../lib/salesData";

export const dynamic = "force-dynamic";

/**
 * Instagram: the connection, and an honest account of what the official API
 * can and cannot provide. Nothing here scrapes.
 */
export default async function InstagramPage({ searchParams }: { searchParams: Promise<{ notice?: string; tone?: string }> }) {
  const { notice, tone } = await searchParams;
  const ctx = await getSalesContext();
  const account = await getInstagramAccount(ctx.repos.sales);
  const sources = await ctx.repos.sales.training.listSources({ kind: "instagram_account" });
  const connected = account?.status === "connected";
  const ready = Boolean(ctx.meta && ctx.box);
  const missing = [...ctx.metaMissing, ...(ctx.box ? [] : ["SALES_TOKEN_ENCRYPTION_KEY"])];
  const meta = (account?.metadata ?? {}) as { pageName?: string; facebookName?: string; otherLinkedAccounts?: string[] };

  return (
    <div>
      <div className="page-header">
        <p className="muted" style={{ marginBottom: 4 }}><Link href="/sales/training">← Sales Training</Link></p>
        <h1>Instagram</h1>
        <p>
          Connect your own Instagram professional account so the Training Agent can check the public posts of Business and
          Creator accounts through Meta’s official Business Discovery API — every day, and whenever you press “Sync now”.
        </p>
      </div>

      <Notice notice={notice} tone={tone} />

      <div className="panel">
        <h2>Connection</h2>
        {account ? (
          <div className="field-grid">
            <div className="field-item">
              <div className="field-label">Account</div>
              <div className="field-value">{account.displayName ?? account.externalUserId} <StatusBadge status={account.status} /></div>
            </div>
            <div className="field-item">
              <div className="field-label">Facebook Page</div>
              <div className="field-value">{meta.pageName ?? "—"}</div>
            </div>
            <div className="field-item">
              <div className="field-label">Last sync</div>
              <div className="field-value">{relativeTime(account.lastSyncAt)}</div>
            </div>
            <div className="field-item">
              <div className="field-label">Access expires</div>
              <div className="field-value">{account.accessExpiresAt ? account.accessExpiresAt.slice(0, 10) : "—"} (reconnect before then)</div>
            </div>
          </div>
        ) : (
          <p className="muted">Not connected.</p>
        )}
        {account?.lastError && <p className="auth-notice auth-notice-error" style={{ marginTop: 12 }}>{account.lastError}</p>}
        {meta.otherLinkedAccounts && meta.otherLinkedAccounts.length > 0 && (
          <p className="muted" style={{ fontSize: 12.5 }}>Other linked accounts not used: {meta.otherLinkedAccounts.join(", ")}.</p>
        )}
        {!ready && (
          <p className="auth-notice" style={{ marginTop: 12 }}>
            Not configured on this deployment. Missing: <strong>{missing.join(", ")}</strong>. Follow the steps below.
          </p>
        )}
        <div className="btn-row" style={{ marginTop: 14 }}>
          {ready && !isDemoMode ? (
            <a className="btn btn-primary" href="/api/integrations/instagram/start">{connected ? "Reconnect" : "Connect with Facebook"}</a>
          ) : (
            <button className="btn btn-primary" type="button" disabled>Connect with Facebook</button>
          )}
          {account && account.status !== "disconnected" && (
            <form action={disconnectInstagramAction}>
              <button className="btn btn-secondary" type="submit" disabled={isDemoMode}>Disconnect</button>
            </form>
          )}
        </div>
        <p className="muted" style={{ fontSize: 12.5, marginBottom: 0 }}>
          {sources.length} Instagram account(s) to learn from
          {sources.length > 0 && `: ${sources.map((s) => s.label).join(", ")}`}. Manage them on{" "}
          <Link href="/sales/training">Sales Training</Link>.
        </p>
      </div>

      <div className="panel">
        <h2>What Instagram allows</h2>
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>You want</th>
                <th>Possible?</th>
                <th>How</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Captions of a Business/Creator account’s posts</td>
                <td><StatusBadge status="approved" /></td>
                <td className="muted">Business Discovery, once connected. Checked daily.</td>
              </tr>
              <tr>
                <td>Posts of a personal account</td>
                <td><StatusBadge status="rejected" /></td>
                <td className="muted">No API allows it. Add posts by URL and paste the caption.</td>
              </tr>
              <tr>
                <td>What is said in a Reel</td>
                <td><StatusBadge status="pending_review" /></td>
                <td className="muted">
                  No API returns audio or transcripts. When Business Discovery includes the video file and you tick “may
                  download media”, it is transcribed; Instagram omits the file for some Reels (e.g. licensed music).
                  Otherwise upload the video or paste a transcript.
                </td>
              </tr>
              <tr>
                <td>On-screen text and visuals</td>
                <td><StatusBadge status="pending_review" /></td>
                <td className="muted">Upload a screenshot; the model reads it.</td>
              </tr>
              <tr>
                <td>A single post from its URL alone</td>
                <td><StatusBadge status="rejected" /></td>
                <td className="muted">
                  Meta’s oEmbed needs App Review and business verification and no longer returns the author or thumbnail.
                  Paste the caption with the URL instead.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <h2>Setting it up (once)</h2>
        <ol style={{ paddingLeft: 18, lineHeight: 1.7, fontSize: 13.5 }}>
          <li>In the Instagram app, switch your account to <strong>Professional</strong> (Business or Creator) and link it to a Facebook Page you manage.</li>
          <li>At developers.facebook.com create an app (type <strong>Business</strong>), add the <strong>Facebook Login for Business</strong> and <strong>Instagram Graph API</strong> products.</li>
          <li>
            Add the redirect URI <code>https://&lt;your domain&gt;/api/integrations/instagram/callback</code> to Facebook Login’s
            valid OAuth redirect URIs.
          </li>
          <li>
            Set <code>META_APP_ID</code>, <code>META_APP_SECRET</code> and <code>SALES_TOKEN_ENCRYPTION_KEY</code> (32 random bytes,
            e.g. <code>openssl rand -hex 32</code>) in Vercel, then redeploy.
          </li>
          <li>Press “Connect with Facebook” and allow: {META_SCOPES.join(", ")}.</li>
          <li>
            While the app is in development mode this works for you as the app’s admin. Using it for anyone else needs
            Meta App Review (Advanced Access for those permissions).
          </li>
        </ol>
      </div>
    </div>
  );
}
