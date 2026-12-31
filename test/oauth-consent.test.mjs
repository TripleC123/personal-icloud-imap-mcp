// Connecting an app must ask first. Real route and ticket code, with the
// sign-in and database faked.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, mock, test } from "node:test";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");
process.env.DATABASE_URL = "postgres://u@127.0.0.1:1/x";
process.env.NEXT_PUBLIC_APP_URL = "https://app.test";

// The signed-in Clerk user. Their row id is the same string.
const fakeClerk = `
  export const getClerkUserId = async () => globalThis.signedIn;
  export const ensureUserRow = async (id) => id;
`;
registerHooks({
  resolve(spec, ctx, next) {
    if (spec !== "@/lib/auth/clerk") return next(spec, ctx);
    return { url: `data:text/javascript,${encodeURIComponent(fakeClerk)}`, shortCircuit: true };
  },
});

const { db } = await import("@/lib/db");
const { signTicket, readTicket, checkAuthorizeRequest, cleanName } = await import("@/lib/auth/consent");
const { isAllowedRedirect } = await import("@/lib/auth/redirects");
const { POST } = await import("@/app/api/oauth/decision/route");

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const request = { clientId: "mcp_a", redirectUri: CALLBACK, codeChallenge: "c".repeat(43), state: "st&=1", scope: null };

let client;
let codes;
mock.method(db, "select", () => ({ from: () => ({ where: () => ({ limit: async () => (client ? [client] : []) }) }) }));
mock.method(db, "insert", () => ({ values: async (v) => void codes.push(v) }));

beforeEach(() => {
  globalThis.signedIn = "user-1";
  client = { id: "mcp_a", name: "Claude", redirectUris: [CALLBACK] };
  codes = [];
});

const post = (fields) =>
  POST(new Request("https://app.test/api/oauth/decision", { method: "POST", body: new URLSearchParams(fields) }));
const query = (extra = {}) =>
  new URLSearchParams({
    response_type: "code",
    client_id: "mcp_a",
    redirect_uri: CALLBACK,
    code_challenge: request.codeChallenge,
    ...extra,
  });

test("Allow makes one code and returns to the app with 303", async () => {
  const res = await post({ ticket: signTicket(request, "user-1"), decision: "allow" });
  assert.equal(res.status, 303);
  const back = new URL(res.headers.get("location"));
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get("state"), "st&=1");
  assert.equal(codes.length, 1);
  assert.equal(back.searchParams.get("code"), codes[0].code);
  assert.equal(codes[0].userId, "user-1");
});

test("Deny returns access_denied and makes no code", async () => {
  const res = await post({ ticket: signTicket(request, "user-1"), decision: "deny" });
  assert.equal(res.status, 303);
  assert.equal(new URL(res.headers.get("location")).searchParams.get("error"), "access_denied");
  assert.equal(codes.length, 0);
});

test("a forged or altered ticket, or no decision, grants nothing", async () => {
  const ticket = signTicket(request, "user-1");
  const [body, sig] = ticket.split(".");
  const edited = JSON.parse(Buffer.from(body, "base64url").toString());
  edited.userId = "user-2";
  const forged = `${Buffer.from(JSON.stringify(edited)).toString("base64url")}.${sig}`;
  assert.equal(readTicket(forged), null);
  for (const fields of [
    { ticket: forged, decision: "allow" },
    { decision: "allow" },
    { ticket: body, decision: "allow" },
    { ticket, decision: "yes" },
  ]) {
    assert.equal((await post(fields)).status, 400);
  }
  assert.equal(codes.length, 0);
});

test("another user, signed out or expired: the screen is shown again", async (t) => {
  const ticket = signTicket(request, "user-1");
  const again = async () => {
    const res = await post({ ticket, decision: "allow" });
    assert.equal(res.status, 303);
    assert.match(res.headers.get("location"), /^https:\/\/app\.test\/api\/oauth\/authorize\?/);
  };
  globalThis.signedIn = "user-2";
  await again();
  globalThis.signedIn = null;
  await again();
  globalThis.signedIn = "user-1";
  const later = Date.now() + 11 * 60 * 1000;
  t.mock.method(Date, "now", () => later);
  await again();
  assert.equal(codes.length, 0);
});

test("the app is checked again when the button is pressed", async () => {
  const ticket = signTicket(request, "user-1");
  client = null;
  assert.equal((await post({ ticket, decision: "allow" })).status, 400);
  assert.equal(codes.length, 0);
});

test("an old app with a foreign callback cannot ask", async () => {
  client.redirectUris = ["https://evil.example/cb"];
  const checked = await checkAuthorizeRequest(query({ redirect_uri: "https://evil.example/cb" }));
  assert.equal(checked.ok, false);
});

test("only an exact registered callback and S256 are accepted", async () => {
  assert.equal((await checkAuthorizeRequest(query())).ok, true);
  assert.equal((await checkAuthorizeRequest(query({ redirect_uri: `${CALLBACK}/x` }))).ok, false);
  assert.equal((await checkAuthorizeRequest(query({ code_challenge_method: "plain" }))).ok, false);
  assert.equal((await checkAuthorizeRequest(query({ response_type: "token" }))).ok, false);
});

test("the app name is cleaned and cut short", () => {
  assert.equal(cleanName("Cla\u202eude\u0000\n  app"), "Cla ude app");
  assert.equal(cleanName("x".repeat(200)).length, 60);
  assert.equal(cleanName(" \u200b "), null);
  assert.equal(cleanName("\u3164"), null);
});

test("no page can be framed, including the other addresses Next serves it at", async () => {
  const { default: config } = await import("../next.config.ts");
  const [rule] = await config.headers();
  assert.equal(rule.source, "/:path*");
  assert.deepEqual(
    rule.headers.map((h) => h.value),
    ["DENY", "frame-ancestors 'none'"],
  );
});

test("only Claude https callbacks are allowed", () => {
  for (const u of [CALLBACK, "https://claude.com/cb", "https://a.claude.ai/cb"]) assert.ok(isAllowedRedirect(u), u);
  for (const u of ["http://claude.ai/cb", "https://evilclaude.ai/cb", "https://claude.ai.evil.example/cb", "http://localhost:1/cb"]) {
    assert.equal(isAllowedRedirect(u), false, u);
  }
});
