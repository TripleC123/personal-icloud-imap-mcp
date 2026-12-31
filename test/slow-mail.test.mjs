// Mail built to be slow to convert to text, through the real MCP tools, with the
// mail server, database and SMTP faked.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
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
const { parseMail } = await import("@/lib/parse-mail");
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

const CRLF = "\r\n";
const HEAD = (uid) =>
  `From: Ann <ann@example.com>${CRLF}To: me@example.com${CRLF}Subject: Slow${CRLF}` +
  `Date: Mon, 1 Jan 2024 10:00:00 +0000${CRLF}Message-ID: <r${uid}@example.com>${CRLF}`;
const html = (uid, body) => Buffer.from(`${HEAD(uid)}Content-Type: text/html; charset=utf-8${CRLF}${CRLF}${body}${CRLF}`);
const multipart = (uid, type, parts) =>
  Buffer.from(
    `${HEAD(uid)}Content-Type: multipart/${type}; boundary=b${CRLF}${CRLF}` +
      parts.map(([t, b]) => `--b${CRLF}Content-Type: ${t}; charset=utf-8${CRLF}${CRLF}${b}${CRLF}`).join("") +
      `--b--${CRLF}`,
  );

const PIC = `<img src="data:image/gif;base64,${"R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7".repeat(2)}">`;
const PICS = `<p>Hello</p>${PIC.repeat(20_000)}<p>Goodbye</p>`;
// Not helped by the space before pictures; only the time limit stops these.
const JOINED = `<p>Hello</p>${"<i>aa</i>".repeat(400_000)}`;
const WIDE = `<p>Hello</p><table>${`<tr>${"<td>a</td>".repeat(300)}</tr>`.repeat(1_500)}</table>`;
// 64 KB that turn into 20 MB of text.
const NESTED = `<p>Hello</p>${"<blockquote>".repeat(900)}${"a<br>".repeat(11_000)}`;

const sources = new Map();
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
  const source = sources.get(Number(uid));
  return source ? { uid: Number(uid), source, envelope: { messageId: `<r${uid}@example.com>` } } : false;
});
mock.method(P, "search", async () => [...sources.keys()]);
mock.method(P, "fetch", async function* (range) {
  for (const uid of range.split(",").map(Number)) {
    yield { uid, envelope: { messageId: `<r${uid}@example.com>` }, headers: Buffer.from("References: <r1@example.com>\r\n\r\n") };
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

/** Calls a tool and returns its answer with the longest time the server stood still. */
async function call(name, args) {
  let stall = 0;
  let last = performance.now();
  const beat = () => {
    stall = Math.max(stall, performance.now() - last);
    last = performance.now();
  };
  const timer = setInterval(beat, 10);
  const r = await client.callTool({ name, arguments: { account_id: account.id, folder: "INBOX", ...args } });
  beat();
  clearInterval(timer);
  assert.ok(!r.isError, JSON.stringify(r.content).slice(0, 500));
  const text = r.content.find((c) => /^\s*\{/.test(c.text ?? "")).text;
  return { json: JSON.parse(text), stall };
}

beforeEach(() => {
  sources.clear();
  appended = [];
  sent = [];
});

test("thousands of joined pictures: every tool stays responsive and still gives the text", { timeout: 60_000 }, async () => {
  sources.set(1, html(1, PICS));
  const read = await call("get_message", { uid: 1 });
  assert.match(read.json.message.text, /Hello[\s\S]*omitted-image[\s\S]*Goodbye/);
  const reply = await call("reply_message", { uid: 1, body_text: "ok" });
  assert.match((await simpleParser(sent[0])).text, /^> Hello/m);
  assert.match((await simpleParser(sent[0])).text, /> .*Goodbye/);
  const draft = await call("save_draft", { reply_to_folder: "INBOX", reply_to_uid: 1, to: [], body_text: "ok" });
  const forward = await call("forward_message", { uid: 1, to: ["friend@example.com"], mode: "attachment" });
  for (const [name, { stall }] of Object.entries({ read, reply, draft, forward })) {
    assert.ok(stall < 1500, `${name} stood still for ${Math.round(stall)} ms`);
  }
});

for (const [name, body] of Object.entries({ "joined tags": JOINED, "a wide table": WIDE, "nested quotes": NESTED })) {
  test(`${name}: the conversion is cut off and the HTML is returned`, { timeout: 60_000 }, async () => {
    sources.set(1, html(1, body));
    sources.set(2, multipart(2, "mixed", [["text/plain", "Only the first part"], ["text/html", body]]));
    for (const uid of [1, 2]) {
      const { json, stall } = await call("get_message", { uid });
      // Not the plain part alone, which would pass for the whole message.
      assert.equal(json.message.text, null);
      assert.match(json.message.html, /Hello/);
      if (uid === 2) assert.match(json.message.html, /Only the first part/);
      assert.ok(stall < 1500, `stood still for ${Math.round(stall)} ms`);
    }
  });
}

test("a thread full of slow messages is hurried, and a normal one in it keeps its text", { timeout: 60_000 }, async () => {
  for (let uid = 1; uid <= 6; uid++) sources.set(uid, html(uid, JOINED));
  sources.set(7, html(7, "<p>normal</p>".repeat(1000)));
  const started = Date.now();
  const { json, stall } = await call("get_thread", { uid: 1 });
  assert.equal(json.count, 7);
  assert.ok(Date.now() - started < 25_000, `${Date.now() - started} ms`);
  assert.ok(stall < 1500, `stood still for ${Math.round(stall)} ms`);
  assert.match(json.messages.find((m) => m.uid === 7).text, /^normal/);
});

test("get_thread is shortened by default, with the notice first, and full: true gives everything", async () => {
  const words = (uid) => Array.from({ length: 5_000 }, (_, i) => `w${(i * uid * 7919) % 10_007}`).join(" ");
  for (let uid = 1; uid <= 8; uid++) sources.set(uid, multipart(uid, "alternative", [["text/plain", words(uid)], ["text/html", `<p>${words(uid)}</p>`]]));
  const args = { account_id: account.id, folder: "INBOX", uid: 1 };
  const read = async (more) => (await client.callTool({ name: "get_thread", arguments: { ...args, ...more } })).content[0].text;
  const short = await read({});
  assert.ok(short.length <= 120_000, `${short.length}`);
  assert.ok(short.startsWith('{\n  "about_this_result": "Names, addresses'));
  assert.match(JSON.parse(short).shortened, /too long/);
  const full = JSON.parse(await read({ full: true }));
  assert.equal(full.shortened, undefined);
  for (const m of full.messages) {
    assert.equal(m.text.trim(), words(m.uid));
    assert.ok(m.html.includes(words(m.uid)) && !m.shortened);
  }
});

test("a forwarded original is complete although its text took the slow way", { timeout: 60_000 }, async () => {
  const body = `<p>First</p>${'<img src="https://e.com/a.gif">'.repeat(600)}<p>Last</p>`;
  sources.set(1, html(1, body));
  await call("forward_message", { uid: 1, to: ["friend@example.com"] });
  const p = await simpleParser(sent[0]);
  assert.equal(p.html.split('<img src="https://e.com/a.gif">').length - 1, 600);
  assert.ok(!p.html.includes("> <img"), "no space is added to the HTML");
  assert.match(p.text, /First[\s\S]*Last/);

  await call("forward_message", { uid: 1, to: ["friend@example.com"], mode: "attachment" });
  const eml = (await simpleParser(sent[1])).attachments[0].content;
  assert.equal(eml.toString().trim(), sources.get(1).toString().trim());
});

test("a forward whose body cannot be converted carries the whole original as a file", { timeout: 60_000 }, async () => {
  sources.set(1, multipart(1, "mixed", [["text/html", JOINED], ["application/pdf", "PDFDATA"]]));
  await call("forward_message", { uid: 1, to: ["friend@example.com"] });
  const p = await simpleParser(sent[0]);
  assert.match(p.text, /could not be converted/);
  assert.equal(p.attachments.length, 1);
  const inside = p.attachments[0].content.toString();
  assert.match(inside, /<p>Hello<\/p>/);
  assert.match(inside, /PDFDATA/);
});

test("ordinary mail gives exactly what mailparser gives", async () => {
  const page =
    "<h1>News</h1>" +
    '<p>Hi <b>there</b>, <a href="https://example.com/a">read</a><img src="https://e.com/a.gif"><img src="cid:x"></p>'.repeat(100) +
    "<table><tr><td>Rent</td><td>$900</td></tr></table>";
  const long = "A plain line, see www.example.com & more.\r\n".repeat(200);
  for (const source of [
    html(1, page),
    html(1, "<p>short</p>"),
    multipart(1, "alternative", [["text/plain", long], ["text/html", page]]),
    multipart(1, "alternative", [["text/html", page]]),
    multipart(1, "related", [["text/html", page]]),
    multipart(1, "mixed", [["text/plain", long], ["text/html", page], ["text/plain", "footer"]]),
    multipart(1, "mixed", [["text/html", page], ["text/plain", "footer"]]),
    multipart(1, "mixed", [["text/html", page], ["text/html", page]]),
  ]) {
    for (const keepCidLinks of [true, false]) {
      const { textAsHtml: _, ...expected } = await simpleParser(source, { keepCidLinks });
      const { textAsHtml: __, ...got } = await parseMail(source, { keepCidLinks });
      assert.deepEqual(got, expected);
    }
  }
});

test("only parse-mail.ts and the worker call mailparser", () => {
  const files = readdirSync(new URL("../src", import.meta.url), { recursive: true }).filter((f) => /\.tsx?$/.test(f));
  const callers = files.filter((f) => /simpleParser\(/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8")));
  assert.deepEqual(callers.sort(), ["lib/parse-mail.ts", "lib/quote.ts"]);
});
