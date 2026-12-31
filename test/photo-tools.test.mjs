// The photo fix through the real MCP tools, with the mail server, database and
// SMTP faked.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, mock, test } from "node:test";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");
process.env.DATABASE_URL = "postgres://u@127.0.0.1:1/x";
process.env.APP_BASE_URL = process.env.NEXT_PUBLIC_APP_URL = "https://app.test";
process.env.FORWARD_ALLOWLIST = "friend@example.com";
delete process.env.SMTP_RELAY_URL;
delete process.env.SMTP_RELAY_SECRET;

const { ImapFlow } = await import("imapflow");
const nodemailer = (await import("nodemailer")).default;
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { db } = await import("@/lib/db");
const { encrypt } = await import("@/lib/crypto");
const { buildMcpServer } = await import("@/lib/mcp/server");
const { GET } = await import("../src/app/api/attachments/[token]/route.ts");
const { simpleParser } = await import("mailparser");

const account = {
  id: "11111111-1111-4111-8111-111111111111",
  userId: "u1",
  email: "me@example.com",
  imapHost: "imap.mail.me.com",
  smtpHost: "smtp.mail.me.com",
  imapPasswordEnc: encrypt("x"),
  smtpPasswordEnc: encrypt("x"),
  signatureHtml: null,
};
mock.method(db, "select", () => ({ from: () => ({ where: () => ({ limit: async () => [account] }) }) }));

const attached = randomBytes(900 * 1024); // pasted photo, sent as an attachment
const written = randomBytes(700 * 1024); // photo written straight into the HTML
const icon = randomBytes(2 * 1024);
const fold = (buf) => buf.toString("base64").replace(/.{76}/g, "$&\r\n");
const part = (headers, body) => `--b\r\n${headers.join("\r\n")}\r\n\r\n${body}\r\n`;
const mail = (n) =>
  Buffer.from(
    [
      "From: Ann <ann@example.com>",
      "To: me@example.com",
      "Subject: Photos",
      `Message-ID: <m${n}@example.com>`,
      n > 1 ? "References: <m1@example.com>" : "X-First: yes",
      'Content-Type: multipart/related; boundary="b"',
      "",
      "",
    ].join("\r\n") +
      part(
        ["Content-Type: text/html"],
        `<p>hello</p><img src="cid:p1"><img src="data:image/png;base64,${written.toString("base64")}">` +
          `<img src="data:image/gif;base64,${icon.toString("base64")}">`,
      ) +
      part(
        ["Content-Type: image/jpeg", "Content-ID: <p1>", "Content-Disposition: inline; filename=a.jpg", "Content-Transfer-Encoding: base64"],
        fold(attached),
      ) +
      "--b--\r\n",
  );
const htmlOnly = Buffer.from(
  `From: ann@example.com\r\nSubject: One\r\nContent-Type: text/html\r\n\r\n<p>hello</p><img src="data:image/png;base64,${written.toString("base64")}">\r\n`,
);

const uids = Array.from({ length: 16 }, (_, i) => i + 1);
const source = (uid) => (uid === 100 ? htmlOnly : mail(uid));
let appended = [];
let sent = [];
const P = ImapFlow.prototype;
mock.method(P, "connect", async () => {});
mock.method(P, "logout", async () => {});
mock.method(P, "getMailboxLock", async () => ({ release() {} }));
mock.method(P, "search", async () => uids);
mock.method(P, "list", async () =>
  ["INBOX", "Sent", "Drafts"].map((path) => ({ path, name: path, specialUse: `\\${path}`, flags: new Set() })),
);
mock.method(P, "fetchOne", async (uid) => ({
  uid: Number(uid),
  source: source(Number(uid)),
  envelope: { messageId: `<m${uid}@example.com>` },
}));
mock.method(P, "fetch", async function* (range) {
  for (const uid of range.split(",").map(Number)) {
    yield { uid, envelope: { messageId: `<m${uid}@example.com>` }, headers: Buffer.from("References: <m1@example.com>\r\n\r\n") };
  }
});
mock.method(P, "append", async (folder, raw) => void appended.push(raw));
mock.method(nodemailer, "createTransport", () => ({
  sendMail: async (m) => (sent.push(m.raw), { accepted: ["a"] }),
  close() {},
}));

const server = buildMcpServer({ userId: "u1" });
const client = new Client({ name: "t", version: "1" });
const [a, b] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(a), client.connect(b)]);

const base = { account_id: account.id, folder: "INBOX" };
async function call(name, args) {
  const r = await client.callTool({ name, arguments: { ...base, ...args } });
  assert.ok(!r.isError, JSON.stringify(r.content).slice(0, 500));
  return r.content;
}
const json = async (name, args) => JSON.parse((await call(name, args))[0].text);
const outgoing = async (raw) => simpleParser(raw, { keepCidLinks: true });
const has = (p, buf) =>
  (p.html || "").includes(buf.toString("base64")) || p.attachments.some((x) => x.content.equals(buf));

beforeEach(() => {
  appended = [];
  sent = [];
});

test("get_message returns notes instead of photos, listing only the large ones", async () => {
  const { message } = await json("get_message", { uid: 1 });
  assert.ok(JSON.stringify(message).length < 3000);
  assert.match(message.html, /omitted-image:image\/jpeg;size=900KB;attachment=0/);
  assert.match(message.html, /omitted-image:image\/png;size=700KB;attachment=1/);
  assert.match(message.html, /omitted-image:image\/gif;size=2KB"/);
  assert.deepEqual(message.attachments.map((x) => [x.index, x.contentType, x.size]), [
    [0, "image/jpeg", attached.length],
    [1, "image/png", written.length],
  ]);
});

test("a 16-message thread stays small", async () => {
  const text = (await call("get_thread", { uid: 1 }))[0].text;
  assert.equal(JSON.parse(text).count, 16);
  assert.ok(text.length < 100_000, `${text.length} characters`);
});

test("both photos can still be fetched, by tool and by download link", async () => {
  const { message } = await json("get_message", { uid: 1 });
  for (const [i, bytes] of [attached, written].entries()) {
    const content = await call("get_attachment", { uid: 1, attachment_index: i });
    assert.ok(Buffer.from(content[1].data, "base64").equals(bytes));
    const token = decodeURIComponent(message.attachments[i].url.split("/").at(-1));
    const res = await GET(new Request("https://app.test"), { params: Promise.resolve({ token }) });
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes));
  }
});

test("reply_message and a reply draft still carry the photos", async () => {
  await call("reply_message", { uid: 1, body_html: "<p>thanks</p>" });
  await call("save_draft", { reply_to_folder: "INBOX", reply_to_uid: 1, to: [], body_html: "<p>thanks</p>" });
  for (const raw of [sent[0], appended.at(-1)]) {
    const p = await outgoing(raw);
    for (const photo of [attached, written, icon]) assert.ok(has(p, photo));
    assert.doesNotMatch(p.html, /omitted-image/);
  }
});

test("a plain-text reply quotes a note, not pages of base64", async () => {
  await call("reply_message", { uid: 100, body_text: "thanks" });
  await call("save_draft", { reply_to_folder: "INBOX", reply_to_uid: 100, to: [], body_text: "thanks" });
  for (const raw of [sent[0], appended.at(-1)]) {
    const p = await outgoing(raw);
    assert.match(p.text, /> hello/);
    assert.match(p.text, /omitted-image:image\/png;size=700KB\]/);
    assert.ok(p.text.length < 500);
  }
});

test("forward_message still carries the photos", async () => {
  const r = await json("forward_message", { uid: 1, to: ["friend@example.com"] });
  assert.equal(r.attachmentCount, 1);
  const p = await outgoing(sent[0]);
  for (const photo of [attached, written, icon]) assert.ok(has(p, photo));
});
