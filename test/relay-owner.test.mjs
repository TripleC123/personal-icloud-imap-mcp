// Only RELAY_OWNER_USER_ID may send through the shared relay. Real MCP tools,
// with the mail server, database, SMTP and relay faked.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, mock, test } from "node:test";

const OWNER = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");
process.env.DATABASE_URL = "postgres://u@127.0.0.1:1/x";
process.env.APP_BASE_URL = process.env.NEXT_PUBLIC_APP_URL = "https://app.test";
process.env.FORWARD_ALLOWLIST = "friend@example.com";

const { ImapFlow } = await import("imapflow");
const nodemailer = (await import("nodemailer")).default;
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { db } = await import("@/lib/db");
const { encrypt } = await import("@/lib/crypto");
const { buildMcpServer } = await import("@/lib/mcp/server");

const accountId = "11111111-1111-4111-8111-111111111111";
let signedIn = OWNER;
mock.method(db, "select", () => ({
  from: () => ({
    where: () => ({
      limit: async () => [
        {
          id: accountId,
          userId: signedIn,
          email: "me@example.com",
          imapHost: "imap.example.com",
          smtpHost: "smtp.example.com",
          imapPasswordEnc: encrypt("x"),
          smtpPasswordEnc: encrypt("x"),
          signatureHtml: null,
        },
      ],
    }),
  }),
}));

let appended = [];
let direct = 0;
let requests = [];
const P = ImapFlow.prototype;
mock.method(P, "connect", async () => {});
mock.method(P, "logout", async () => {});
mock.method(P, "getMailboxLock", async () => ({ release() {} }));
mock.method(P, "messageFlagsAdd", async () => true);
mock.method(P, "list", async () =>
  ["INBOX", "Sent", "Drafts"].map((path) => ({ path, name: path, specialUse: `\\${path}`, flags: new Set() })),
);
mock.method(P, "fetchOne", async () => ({
  uid: 1,
  source: Buffer.from("From: ann@example.com\r\nTo: me@example.com\r\nSubject: Hi\r\nMessage-ID: <m1@example.com>\r\n\r\nhello\r\n"),
  envelope: { messageId: "<m1@example.com>" },
}));
mock.method(P, "append", async (folder) => void appended.push(folder));
mock.method(nodemailer, "createTransport", () => ({
  sendMail: async () => (direct++, { accepted: ["a"] }),
  close() {},
}));
mock.method(globalThis, "fetch", async (url) => {
  requests.push(String(url));
  return new Response(JSON.stringify({ outcome: "sent", smtpCode: 250 }));
});

async function call(userId, name, args) {
  signedIn = userId;
  const server = buildMcpServer({ userId });
  const client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = await client.callTool({ name, arguments: args });
  await client.close();
  return { error: !!r.isError, text: r.content[0].text };
}

const sends = (tag) => [
  ["send_message", { account_id: accountId, to: ["a@b.com"], subject: `s ${tag}`, body_text: "x" }],
  ["reply_message", { account_id: accountId, folder: "INBOX", uid: 1, body_text: `r ${tag}` }],
  ["forward_message", { account_id: accountId, folder: "INBOX", uid: 1, to: ["friend@example.com"], comment_text: `f ${tag}` }],
];
const STATUS = { request_id: "abcdefghijklmnop" };

beforeEach(() => {
  appended = [];
  direct = 0;
  requests = [];
  process.env.SMTP_RELAY_URL = "https://relay.test";
  process.env.SMTP_RELAY_SECRET = "s3cret";
  process.env.RELAY_OWNER_USER_ID = OWNER;
});

test("another user sends nothing by any tool, and gets a draft", async () => {
  for (const [name, args] of sends("other")) {
    appended = [];
    const r = await call(OTHER, name, args);
    assert.ok(r.error, name);
    assert.match(r.text, /Not sent: this server's mail relay only sends for the server's owner/, name);
    assert.deepEqual(appended, ["Drafts"], name);
  }
  const status = await call(OTHER, "check_send_status", STATUS);
  assert.ok(status.error);
  assert.match(status.text, /only sends for the server's owner/);
  assert.equal(requests.length, 0);
  assert.equal(direct, 0);
});

test("without an owner ID nobody sends", async () => {
  delete process.env.RELAY_OWNER_USER_ID;
  for (const [name, args] of sends("unset")) {
    appended = [];
    const r = await call(OWNER, name, args);
    assert.match(r.text, /RELAY_OWNER_USER_ID is not set/, name);
    assert.deepEqual(appended, ["Drafts"], name);
  }
  assert.equal(requests.length, 0);
  assert.equal(direct, 0);
});

test("the owner sends through the relay with every tool", async () => {
  for (const [name, args] of sends("owner")) {
    const r = await call(OWNER, name, args);
    assert.ok(!r.error, `${name}: ${r.text}`);
  }
  assert.equal(requests.filter((u) => u === "https://relay.test/send").length, 3);
  assert.ok(!(await call(OWNER, "check_send_status", STATUS)).error);
  assert.equal(direct, 0);
});

test("with no relay, an owner ID changes nothing: everyone sends directly", async () => {
  delete process.env.SMTP_RELAY_URL;
  delete process.env.SMTP_RELAY_SECRET;
  const [name, args] = sends("direct")[0];
  assert.ok(!(await call(OTHER, name, args)).error);
  assert.equal(direct, 1);
  assert.equal(requests.length, 0);
});
