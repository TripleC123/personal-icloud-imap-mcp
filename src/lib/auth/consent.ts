import { createHmac, timingSafeEqual } from "node:crypto";
import { loadClient } from "@/lib/auth/oauth";
import { isAllowedRedirect } from "@/lib/auth/redirects";

/** What the app asked for, exactly as shown on the approval screen. */
export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope: string | null;
}
export interface ConsentTicket extends AuthorizeRequest {
  userId: string;
  exp: number; // unix seconds
}

const TTL_SECONDS = 10 * 60;

function sign(body: string): Buffer {
  const raw = process.env.MCP_MASTER_KEY;
  if (!raw) throw new Error("MCP_MASTER_KEY is not set");
  const key = createHmac("sha256", Buffer.from(raw, "base64")).update("oauth-consent-v1").digest();
  return createHmac("sha256", key).update(body).digest();
}

export function signTicket(request: AuthorizeRequest, userId: string): string {
  const ticket: ConsentTicket = { ...request, userId, exp: Math.floor(Date.now() / 1000) + TTL_SECONDS };
  const body = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  return `${body}.${sign(body).toString("base64url")}`;
}

/** The ticket if we made it. The caller still checks its user and `exp`. */
export function readTicket(token: string): ConsentTicket | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const given = Buffer.from(sig, "base64url");
  const expected = sign(body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
}

/** Checks a request against the registered app. Used before showing and again before granting. */
export async function checkAuthorizeRequest(p: {
  get(name: string): string | null;
}): Promise<{ ok: true; request: AuthorizeRequest; appName: string | null } | { ok: false; problem: string }> {
  const clientId = p.get("client_id");
  const redirectUri = p.get("redirect_uri");
  const codeChallenge = p.get("code_challenge");
  if (!clientId || !redirectUri || !codeChallenge || p.get("response_type") !== "code") {
    return { ok: false, problem: "The app's request is missing something." };
  }
  if ((p.get("code_challenge_method") ?? "S256") !== "S256") {
    return { ok: false, problem: "The app asked for a security method this server doesn't support." };
  }
  const client = await loadClient(clientId);
  if (!client) return { ok: false, problem: "This server doesn't know that app." };
  if (!client.redirectUris.includes(redirectUri) || !isAllowedRedirect(redirectUri)) {
    return { ok: false, problem: "The app asked to send you to an address that isn't approved." };
  }
  return {
    ok: true,
    request: { clientId, redirectUri, codeChallenge, state: p.get("state") ?? "", scope: p.get("scope") },
    appName: cleanName(client.name),
  };
}

/** The app picks its own name: drop control and direction-changing characters, and cut it short. */
export function cleanName(name: string | null): string | null {
  const s = (name ?? "").replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]+/gu, " ").trim();
  return s ? [...s].slice(0, 60).join("") : null;
}

export function authorizeQuery(r: AuthorizeRequest): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: r.clientId,
    redirect_uri: r.redirectUri,
    code_challenge: r.codeChallenge,
    code_challenge_method: "S256",
  });
  if (r.state) q.set("state", r.state);
  if (r.scope !== null) q.set("scope", r.scope);
  return q.toString();
}
