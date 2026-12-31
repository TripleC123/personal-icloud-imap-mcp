import type { Metadata } from "next";
import { UserButton } from "@clerk/nextjs";
import { getCurrentUserRowId } from "@/lib/auth/clerk";
import { checkAuthorizeRequest, signTicket } from "@/lib/auth/consent";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Allow this app?" };

export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  // A repeated parameter counts as missing.
  const checked = await checkAuthorizeRequest({
    get: (k) => (typeof params[k] === "string" ? params[k] : null),
  });
  if (!checked.ok) {
    return (
      <main className="container-narrow">
        <div className="card stack">
          <h2>This app can&apos;t be connected</h2>
          <p>{checked.problem} Nothing was shared. Go back to the app and connect again.</p>
        </div>
      </main>
    );
  }
  const ticket = signTicket(checked.request, await getCurrentUserRowId());
  const host = new URL(checked.request.redirectUri).hostname;
  return (
    <main className="container-narrow">
      <div className="card stack">
        <div className="row row-between">
          <h2>Allow this app?</h2>
          <UserButton showName />
        </div>
        <div>
          <p className="muted">App name (chosen by the app, not checked)</p>
          <strong style={{ overflowWrap: "anywhere" }}>{checked.appName ?? "No name given"}</strong>
        </div>
        <div>
          <p className="muted">Sends you back to</p>
          <strong style={{ overflowWrap: "anywhere" }}>{host}</strong>
        </div>
        <p>
          If you allow it, this app can read, send, move and delete your email, and read and change
          your calendars, until you disconnect it.
        </p>
        <div className="alert alert-warning">
          Only press Allow if you just started connecting this app yourself. If a link or a message
          brought you here, press Deny.
        </div>
        <form method="post" action="/api/oauth/decision" className="row">
          <input type="hidden" name="ticket" value={ticket} />
          <button className="btn" name="decision" value="deny">Deny</button>
          <button className="btn btn-primary" name="decision" value="allow">Allow</button>
        </form>
      </div>
    </main>
  );
}
