// Editing where a saved password is sent. Real route handlers, with sign-in and
// the database faked.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, mock, test } from "node:test";

registerHooks({
  resolve: (spec, ctx, next) =>
    spec === "@clerk/nextjs/server"
      ? { url: "data:text/javascript,export const auth=async()=>({userId:'c1'})", shortCircuit: true }
      : next(spec, ctx),
});
process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");
process.env.DATABASE_URL = "postgres://u@127.0.0.1:1/x";

const { db } = await import("@/lib/db");
const mailRoutes = await import("../src/app/api/accounts/route.ts");
const mailRoute = await import("../src/app/api/accounts/[id]/route.ts");
const calRoutes = await import("../src/app/api/calendar-accounts/route.ts");
const calRoute = await import("../src/app/api/calendar-accounts/[id]/route.ts");
const { isKnownHost } = await import("@/lib/known-hosts");

const SAVED = {
  id: "a1",
  imapHost: "imap.mail.me.com",
  imapPort: 993,
  smtpHost: "smtp.mail.me.com",
  smtpPort: 587,
  caldavUrl: "https://caldav.icloud.com",
};
let row;
let writes;
mock.method(db, "select", () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }));
mock.method(db, "update", () => ({ set: (patch) => ({ where: async () => void writes.push(patch) }) }));
mock.method(db, "insert", () => ({ values: (v) => ({ returning: async () => (writes.push(v), [{ id: "n" }]) }) }));
beforeEach(() => {
  row = { ...SAVED };
  writes = [];
});

async function send(handler, body) {
  const req = new Request("https://app.test", { method: "POST", body: JSON.stringify(body) });
  const res = await handler(req, { params: Promise.resolve({ id: "a1" }) });
  return { status: res.status, body: await res.json() };
}
const mail = (body) => send(mailRoute.PATCH, body);
const cal = (body) => send(calRoute.PATCH, body);

async function refused(result, field) {
  const r = await result;
  assert.equal(r.status, 400);
  assert.equal(r.body.field, field);
  assert.doesNotMatch(r.body.error, /hunter2/);
  assert.deepEqual(writes, []);
}

test("another server is refused, with or without the password, and nothing is written", async () => {
  await refused(mail({ imapHost: "evil.test", isDefault: true }), "imapHost");
  await refused(mail({ smtpHost: "evil.test", smtpPassword: "hunter2" }), "smtpHost");
  await refused(cal({ caldavUrl: "https://evil.test", password: "hunter2", isDefault: true }), "caldavUrl");
});

test("lookalike servers are refused", async () => {
  for (const host of ["imap.mail.me.com.evil.test", "evilimap.mail.me.com", "imap.mail.me.com.", "17.0.0.1", "imap.gmail.com"]) {
    await refused(mail({ imapHost: host, imapPassword: "hunter2" }), "imapHost");
  }
  for (const url of [
    "http://caldav.icloud.com",
    "https://caldav.icloud.com@evil.test",
    "https://u:p@caldav.icloud.com",
    "https://p1-caldav.icloud.com.evil.test",
    "https://evilcaldav.icloud.com",
    "https://caldav.fastmail.com",
  ]) {
    await refused(cal({ caldavUrl: url, password: "hunter2" }), "caldavUrl");
  }
  assert.ok(isKnownHost("caldav", "p99-caldav.icloud.com"));
});

test("a changed port or server needs that section's password", async () => {
  await refused(mail({ imapPort: 143 }), "imapPassword");
  await refused(mail({ smtpPort: 465, imapPassword: "hunter2" }), "smtpPassword");
  await refused(cal({ caldavUrl: "https://p01-caldav.icloud.com" }), "password");
  await refused(cal({ caldavUrl: "https://caldav.icloud.com:8443" }), "password");
});

test("with the password, server and password are written together", async () => {
  assert.equal((await mail({ imapPort: 143, imapPassword: "hunter2" })).status, 200);
  assert.equal(writes[0].imapPort, 143);
  assert.ok(writes[0].imapPasswordEnc);
  writes = [];
  assert.equal((await cal({ caldavUrl: "https://p01-caldav.icloud.com", password: "hunter2" })).status, 200);
  assert.equal(writes[0].caldavUrl, "https://p01-caldav.icloud.com");
  assert.ok(writes[0].passwordEnc);
});

test("an unchanged form saves, and leaves the server columns alone", async () => {
  assert.equal((await mail({ ...SAVED, imapHost: "IMAP.Mail.Me.Com ", label: "x" })).status, 200);
  assert.equal((await cal({ caldavUrl: SAVED.caldavUrl, label: "x" })).status, 200);
  for (const patch of writes) {
    for (const key of ["imapHost", "imapPort", "smtpHost", "smtpPort", "caldavUrl", "passwordEnc", "imapPasswordEnc"]) {
      assert.ok(!(key in patch), key);
    }
  }
});

test("an account already on another server can still be renamed", async () => {
  row = { ...SAVED, imapHost: "old.test", caldavUrl: "http://old.test" };
  assert.equal((await mail({ imapHost: "old.test", label: "x" })).status, 200);
  assert.equal((await cal({ caldavUrl: "http://old.test", label: "x" })).status, 200);
});

test("new accounts must use iCloud too", async () => {
  const account = {
    label: "a", email: "me@icloud.com", imapHost: "imap.mail.me.com", imapPort: 993, imapSecure: true,
    imapUser: "me", imapPassword: "hunter2", smtpHost: "smtp.mail.me.com", smtpPort: 587, smtpSecure: false,
    smtpUser: "me", smtpPassword: "hunter2",
  };
  await refused(send(mailRoutes.POST, { ...account, smtpHost: "evil.test" }), "smtpHost");
  await refused(send(calRoutes.POST, { label: "a", caldavUrl: "https://evil.test", username: "me", password: "hunter2" }), "caldavUrl");
  assert.equal((await send(mailRoutes.POST, { ...account, imapHost: " IMAP.mail.me.com " })).status, 201);
  assert.equal(writes.at(-1).imapHost, "imap.mail.me.com");
});

test("a host is saved without stray spaces, and an old one is tidied on save", async () => {
  row = { ...SAVED, imapHost: "imap.mail.me.com " };
  assert.equal((await mail({ imapHost: "imap.mail.me.com" })).status, 200);
  assert.equal(writes[0].imapHost, "imap.mail.me.com");
});
