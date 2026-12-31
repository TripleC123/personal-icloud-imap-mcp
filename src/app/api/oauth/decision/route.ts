import { NextResponse } from "next/server";
import { ensureUserRow, getClerkUserId } from "@/lib/auth/clerk";
import { authorizeQuery, checkAuthorizeRequest, readTicket } from "@/lib/auth/consent";
import { appBaseUrl, createAuthCode } from "@/lib/auth/oauth";

export const dynamic = "force-dynamic";

// Always 303, so the browser follows with a GET instead of posting the form again.
const go = (url: string | URL) => NextResponse.redirect(url, 303);

export async function POST(req: Request) {
  const form = new URLSearchParams(await req.text());
  const ticket = readTicket(form.get("ticket") ?? "");
  const decision = form.get("decision");
  if (!ticket || (decision !== "allow" && decision !== "deny")) {
    return new NextResponse("This approval isn't valid. Go back to the app and connect again.", { status: 400 });
  }
  const query = authorizeQuery(ticket);
  const clerkUserId = await getClerkUserId();
  const userId = clerkUserId && (await ensureUserRow(clerkUserId));
  // Signed out, someone else now, or too old: show the screen again.
  if (userId !== ticket.userId || ticket.exp < Date.now() / 1000) {
    return go(`${appBaseUrl()}/api/oauth/authorize?${query}`);
  }
  const checked = await checkAuthorizeRequest(new URLSearchParams(query));
  if (!checked.ok) return new NextResponse(checked.problem, { status: 400 });

  const back = new URL(ticket.redirectUri);
  if (decision === "allow") {
    back.searchParams.set(
      "code",
      await createAuthCode({ ...checked.request, userId, codeChallengeMethod: "S256" }),
    );
  } else {
    back.searchParams.set("error", "access_denied");
  }
  if (ticket.state) back.searchParams.set("state", ticket.state);
  return go(back);
}
