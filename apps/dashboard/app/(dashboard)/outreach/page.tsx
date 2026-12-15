import Link from "next/link";
import { getIntegrationStatus } from "../../../lib/data";

export const dynamic = "force-dynamic";

/**
 * Whether this deployment can contact a business, and how.
 *
 * Read from the actual configuration on every load. This page used to say
 * flatly that no provider was installed, which stopped being true once Resend
 * and Twilio sending were built — and a page that calls a live channel
 * "disabled" invites treating a real send as a rehearsal.
 */
export default function OutreachPage() {
  const { email, sms, outreachTag } = getIntegrationStatus();
  const anyReady = email.ready || sms.ready;

  return (
    <div>
      <div className="page-header">
        <h1>Outreach</h1>
        <p>
          {anyReady
            ? `Status: ${outreachTag}. Messages go out only after you approve each one.`
            : "Status: Off. Nothing can be sent to a business until a provider is connected."}
        </p>
      </div>

      <div className="panel">
        <h2>Channels</h2>
        <table>
          <thead>
            <tr>
              <th>Channel</th>
              <th>Status</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Email (Resend)</td>
              <td>
                <span className={`badge ${email.ready ? "badge-complete" : "badge-draft"}`}>
                  {email.ready ? "Connected" : "Not set up"}
                </span>
              </td>
              <td>{email.ready ? `Sending from ${process.env.RESEND_FROM_EMAIL}.` : email.explanation}</td>
            </tr>
            <tr>
              <td>SMS (Twilio)</td>
              <td>
                <span className={`badge ${sms.ready ? "badge-complete" : "badge-draft"}`}>
                  {sms.ready ? "Connected" : "Not set up"}
                </span>
              </td>
              <td>{sms.explanation}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="panel">
        <h2>How sending works</h2>
        <p className="muted" style={{ margin: "0 0 10px" }}>
          Nothing is ever sent automatically. Every message is a draft until you approve it.
        </p>
        <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.9 }}>
          <li>
            Ask the <Link href="/manager">Manager</Link> to write to a business. It drafts the email and waits for your
            approval.
          </li>
          <li>
            Replies the AI writes are in <Link href="/sales/inbox">Inbox &amp; Drafts</Link>. A reply to an email that
            arrived in a connected mailbox is sent from that mailbox; anything else goes through this channel.
          </li>
          <li>People who ask to stop are recorded and never contacted again.</li>
        </ul>
      </div>
    </div>
  );
}
