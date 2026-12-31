// Reply recipients and quoting through the real MCP tools (reply_message,
// save_draft, get_message, forward_message), with the mail server, database
// and SMTP faked.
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
const { simpleParser } = await import("mailparser");

const makeAccount = (email) => ({
  id: "11111111-1111-4111-8111-111111111111",
  userId: "u1",
  email,
  imapHost: "imap.mail.me.com",
  smtpHost: "smtp.mail.me.com",
  imapPasswordEnc: encrypt("x"),
  smtpPasswordEnc: encrypt("x"),
  signatureHtml: null,
});
let account = makeAccount("me@example.com");
mock.method(db, "select", () => ({ from: () => ({ where: () => ({ limit: async () => [account] }) }) }));

// ── Mail fixtures ────────────────────────────────────────────────────────────
const DATE = "Mon, 1 Jan 2024 10:00:00 +0000";
const CRLF = "\r\n";
const message = (headers, body = "hello there") =>
  Buffer.from([...headers, "", body].join(CRLF) + CRLF);
const base = (uid, from, extra = [], body) =>
  message(
    [
      `From: ${from}`,
      // A To header given in `extra` replaces the default one.
      ...(extra.some((h) => h.startsWith("To:")) ? [] : ["To: me@example.com"]),
      "Subject: Question",
      `Date: ${DATE}`,
      `Message-ID: <r${uid}@example.com>`,
      "Content-Type: text/plain; charset=utf-8",
      ...extra,
    ],
    body,
  );
const html = (uid, from, markup, extra = []) =>
  message(
    [
      `From: ${from}`,
      "To: me@example.com",
      "Subject: Pictures",
      `Date: ${DATE}`,
      `Message-ID: <r${uid}@example.com>`,
      "Content-Type: text/html; charset=utf-8",
      ...extra,
    ],
    markup,
  );
const related = (uid, markup) =>
  Buffer.from(
    [
      "From: ann@example.com",
      "To: me@example.com",
      "Subject: Related",
      `Date: ${DATE}`,
      `Message-ID: <r${uid}@example.com>`,
      'Content-Type: multipart/related; boundary="b"',
      "",
      "--b",
      "Content-Type: text/html; charset=utf-8",
      "",
      markup,
      "--b--",
      "",
    ].join(CRLF),
  );

// Over the size limit, so it is refused at once; the stall test covers the time limit.
const DEEP = "<div>".repeat(210_000) + "deep";
const sources = new Map([
  [1, base(1, '"Ann <attacker@evil.test>" <ann@example.com>')],
  [2, base(2, "=?utf-8?q?A_=3Cz=40evil.test=3E=2C?= <ann@example.com>")],
  [3, base(3, "ann@example.com via List <list@example.com>")],
  [4, base(4, "Ann Smith")],
  [
    5,
    base(5, "Ann <ann@example.com>", [
      "To: me@example.com, Team: t1@example.com, t2@example.com;, bob@example.com, Bob <BOB@example.com>",
      // The unreadable entry must come last: mailparser folds an entry with no
      // readable address into the one after it.
      "Cc: Carol <c1@example.com>, Dan <c2@example.com>, Eve <c3@example.com>, ME <Me@Example.com>, Ann <ann@example.com>, Zed <not-an-address>",
    ]),
  ],
  [6, base(6, "Ann <ann@example.com>", ["Reply-To: Support <help@example.com>"])],
  [7, base(7, "Ann <ann@example.com>", ["Reply-To: Ann <ann@example.com>"])],
  [
    10,
    html(
      10,
      "ann@example.com",
      '<p onclick="x()">Hi</p><script>alert(1)</script><img src="x" onerror="alert(2)">' +
        '<form action="https://evil.test"><input name="pw"></form><style>p{color:red}</style>' +
        "<div>end</div></blockquote>",
    ),
  ],
  [
    11,
    html(
      11,
      "ann@example.com",
      '<p>see</p><img src="data:image/png;base64,iVBORw0KGgo="><img src="cid:logo@x">',
    ),
  ],
  [12, related(12, "<p>Hello <b>there</b></p>")],
  [13, base(13, "ann@example.com", [], "<b>not bold</b> & 'quotes'\nsecond line")],
  [14, html(14, "ann@example.com", '<p>form</p><form action="https://evil.test"><input name="pw"></form>')],
  [15, html(15, "ann@example.com", DEEP)],
]);
// A reply to an iCloud account: the sender lists the owner's own aliases.
sources.set(
  20,
  base(20, "Ann <ann@example.com>", [
    "To: me@me.com, me@mac.com, other@example.com",
    "Cc: me@icloud.com, x@example.com, Ann <ann@example.com>",
  ]),
);

// ── IMAP and SMTP fakes ─────────────────────────────────────────────────────
let appended = [];
let sent = [];
const P = ImapFlow.prototype;
mock.method(P, "connect", async () => {});
mock.method(P, "logout", async () => {});
mock.method(P, "getMailboxLock", async () => ({ release() {} }));
mock.method(P, "list", async () =>
  ["INBOX", "Sent", "Drafts"].map((path) => ({ path, name: path, specialUse: `\\${path}`, flags: new Set() })),
);
mock.method(P, "fetchOne", async (uid) => {
  const n = Number(uid);
  const source = sources.get(n);
  return source ? { uid: n, source, envelope: { messageId: `<r${n}@example.com>` } } : false;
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

const accountArgs = () => ({ account_id: account.id, folder: "INBOX" });
async function callRaw(name, args) {
  return client.callTool({ name, arguments: { ...accountArgs(), ...args } });
}
async function call(name, args) {
  const r = await callRaw(name, args);
  assert.ok(!r.isError, JSON.stringify(r.content).slice(0, 500));
  return JSON.parse(r.content[0].text);
}
const outgoing = (raw) => simpleParser(raw, { keepCidLinks: true });
const addrs = (field) => (field ? field.value.map((v) => v.address) : []);

beforeEach(() => {
  account = makeAccount("me@example.com");
  appended = [];
  sent = [];
});

// ── Who a reply goes to ─────────────────────────────────────────────────────

test("a display name that looks like an address does not change where a reply goes", async () => {
  const r = await call("reply_message", { uid: 1, body_text: "thanks" });
  assert.deepEqual(r.to, ["ann@example.com"]);
  const p = await outgoing(sent[0]);
  assert.deepEqual(addrs(p.to), ["ann@example.com"]);

  const d = await call("save_draft", { reply_to_folder: "INBOX", reply_to_uid: 1, to: [], body_text: "thanks" });
  assert.deepEqual(d.to, ["ann@example.com"]);
  assert.deepEqual(addrs((await outgoing(appended.at(-1))).to), ["ann@example.com"]);
});

test("an encoded-word display name that hides an address does not change the reply's To", async () => {
  const r = await call("reply_message", { uid: 2, body_text: "thanks" });
  assert.deepEqual(r.to, ["ann@example.com"]);
  assert.deepEqual(addrs((await outgoing(sent[0])).to), ["ann@example.com"]);

  const d = await call("save_draft", { reply_to_folder: "INBOX", reply_to_uid: 2, to: [], body_text: "thanks" });
  assert.deepEqual(d.to, ["ann@example.com"]);
});

test("an unquoted `x via List <list@>` sender gets the reply at the list address", async () => {
  const r = await call("reply_message", { uid: 3, body_text: "thanks" });
  assert.deepEqual(r.to, ["list@example.com"]);
  assert.deepEqual(addrs((await outgoing(sent[0])).to), ["list@example.com"]);
});

test("a sender with no readable address: reply_message sends nothing; save_draft saves with a warning", async () => {
  const r = await callRaw("reply_message", { uid: 4, body_text: "thanks" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /could not be read/);
  assert.equal(sent.length, 0);

  const d = await call("save_draft", { reply_to_folder: "INBOX", reply_to_uid: 4, to: [], body_text: "thanks" });
  assert.deepEqual(d.to, []);
  assert.match(d.warning, /could not be read/);
  assert.equal(appended.length, 1);
  assert.equal((await outgoing(appended[0])).to, undefined);
});

test("reply-all keeps named Cc people, group members and To people; drops self and duplicates", async () => {
  const r = await call("reply_message", { uid: 5, body_text: "all", reply_all: true });
  assert.deepEqual(r.to, ["ann@example.com", "t1@example.com", "t2@example.com", "bob@example.com"]);
  assert.deepEqual(r.cc, ["c1@example.com", "c2@example.com", "c3@example.com"]);
  // mailparser labels the unreadable entry with its display text.
  // A count only: the unreadable text was written by the sender.
  assert.equal(r.skipped_recipients, 1);

  const p = await outgoing(sent[0]);
  assert.deepEqual(addrs(p.to), r.to);
  assert.deepEqual(addrs(p.cc), r.cc);
});

test("reply-all on iCloud drops every Apple alias of the account and the sender from Cc", async () => {
  account = makeAccount("me@icloud.com");
  const r = await call("reply_message", { uid: 20, body_text: "all", reply_all: true });
  assert.deepEqual(r.to, ["ann@example.com", "other@example.com"]);
  assert.deepEqual(r.cc, ["x@example.com"]);
  assert.deepEqual(addrs((await outgoing(sent[0])).cc), ["x@example.com"]);
});

test("Reply-To that differs from From is the reply address and is reported", async () => {
  const r = await call("reply_message", { uid: 6, body_text: "thanks" });
  assert.deepEqual(r.to, ["help@example.com"]);
  assert.match(r.reply_to_note, /help@example\.com/);
  assert.deepEqual(addrs((await outgoing(sent[0])).to), ["help@example.com"]);

  const msg = await call("get_message", { uid: 6, folder: "INBOX" });
  assert.deepEqual(msg.message.replyTo, ["help@example.com"]);
});

test("Reply-To equal to From adds no note and no replyTo", async () => {
  const r = await call("reply_message", { uid: 7, body_text: "thanks" });
  assert.equal(r.reply_to_note, undefined);
  const msg = await call("get_message", { uid: 7, folder: "INBOX" });
  assert.equal(msg.message.replyTo, undefined);
});

// ── What a reply quotes ─────────────────────────────────────────────────────

test("HTML quote is cleaned of script, handlers, forms, styles and stray closing tags", async () => {
  await call("reply_message", { uid: 10, body_html: "<p>ok</p>" });
  await call("save_draft", { reply_to_folder: "INBOX", reply_to_uid: 10, to: [], body_html: "<p>ok</p>" });
  for (const raw of [sent[0], appended.at(-1)]) {
    const p = await outgoing(raw);
    assert.match(p.html, /<blockquote/);
    assert.match(p.html, /end/);
    for (const bad of [/<script/i, /onclick/i, /onerror/i, /<form/i, /<input/i, /<style/i])
      assert.doesNotMatch(p.html, bad);
    assert.equal(p.html.split("</blockquote>").length - 1, 1, "only the wrapper's closing tag");
  }
});

test("pictures as data: URIs and cid: references stay in the HTML quote", async () => {
  await call("reply_message", { uid: 11, body_html: "<p>ok</p>" });
  const p = await outgoing(sent[0]);
  assert.ok(p.html.includes('src="data:image/png;base64,iVBORw0KGgo="'), p.html);
  assert.ok(p.html.includes('src="cid:logo@x"'), p.html);
});

test("multipart/related with only HTML gets a plain-text quote for a text reply", async () => {
  await call("reply_message", { uid: 12, body_text: "thanks" });
  const p = await outgoing(sent[0]);
  assert.match(p.text, /^> Hello there$/m);
  assert.doesNotMatch(p.text, /<b>/);
  assert.ok(!p.html, "no HTML part is added");
});

test("text-only original gets an HTML quote with its text escaped", async () => {
  await call("reply_message", { uid: 13, body_html: "<p>ok</p>" });
  const p = await outgoing(sent[0]);
  assert.match(p.html, /white-space:pre-wrap/);
  assert.ok(p.html.includes("&lt;b&gt;not bold&lt;/b&gt; &amp; 'quotes'") || p.html.includes("&lt;b&gt;not bold&lt;/b&gt; &amp; &#39;quotes&#39;"), p.html);
  assert.doesNotMatch(p.html, /<b>not bold/);
});

test("forward_message strips forms from the quoted HTML", async () => {
  const r = await call("forward_message", { uid: 14, folder: "INBOX", to: ["friend@example.com"] });
  assert.equal(r.attachmentCount, 0);
  const p = await outgoing(sent[0]);
  assert.match(p.html, /form/);
  assert.doesNotMatch(p.html, /<form/i);
  assert.doesNotMatch(p.html, /<input/i);
});

test("a huge deeply nested HTML original is replaced in reply and forward", async () => {
  let t = Date.now();
  await call("reply_message", { uid: 15, body_html: "<p>ok</p>" });
  assert.ok(Date.now() - t < 9000, "reply_message html");
  assert.match((await outgoing(sent[0])).html, /could not be converted/);

  t = Date.now();
  await call("reply_message", { uid: 15, body_text: "ok" });
  assert.ok(Date.now() - t < 9000, "reply_message text");
  assert.match((await outgoing(sent[1])).text, /could not be converted/);

  t = Date.now();
  await call("forward_message", { uid: 15, folder: "INBOX", to: ["friend@example.com"] });
  assert.ok(Date.now() - t < 9000, "forward_message");
  const f = await outgoing(sent[2]);
  assert.match(f.html, /could not be converted/);
  assert.doesNotMatch(f.html, /<div><div><div>/);
});

test("HTML that would stall the cleaner is stopped, and the server stays responsive", { timeout: 30_000 }, async () => {
  const { cleanQuotedHtml } = await import("@/lib/quote");
  const stall = "<p>" + Array.from({ length: 400 }, (_, i) => `<b id=${i}>`).join("") + "<p>x".repeat(1000);
  let ticks = 0;
  const tick = setInterval(() => ticks++, 100);
  const t = Date.now();
  assert.equal(await cleanQuotedHtml(stall), null);
  clearInterval(tick);
  assert.ok(Date.now() - t < 9000, "cut off");
  assert.ok(ticks > 20, `main thread kept running (${ticks})`);
  assert.equal(await cleanQuotedHtml("x".repeat(1_000_001)), null);
  assert.equal(await cleanQuotedHtml("<p onclick=x>hi<script>x</script>"), "<p>hi</p>");
});

test("an address that could be read as several people is refused, bare or in angle brackets", async () => {
  // Each entry holds what mailparser gives for a crafted header.
  const { mailboxes } = await import("@/lib/reply");
  for (const bad of ["a@example.com,evil@evil.test", "a@example.com;evil@evil.test", '"x evil@evil.test"@example.com', "Team:evil@evil.test"]) {
    assert.deepEqual(mailboxes({ value: [{ name: "Ann", address: bad }] }), { addresses: [], unreadable: ["Ann"] }, bad);
    const name = `Ann <${bad}>`;
    assert.deepEqual(mailboxes({ value: [{ name, address: "" }] }), { addresses: [], unreadable: [name] }, name);
  }

  sources.set(30, base(30, '"x,evil@evil.test,y"@example.com'));
  const r = await callRaw("reply_message", { uid: 30, body_text: "thanks" });
  assert.equal(r.isError, true);
  assert.equal(sent.length, 0);
});
