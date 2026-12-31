// What an MCP client sees from every tool: the tools/list answer, the exact
// text of each result and error, and what each call did on the way there
// (database lookups, mail, SMTP and calendar traffic, in order).
//
// The expected values are in tool-contract.json. After a wanted change, run
//   UPDATE_TOOL_CONTRACT=1 node --test test/tool-contract.test.mjs
// and review the difference like any other code.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { after, mock, test } from "node:test";

process.env.MCP_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.DATABASE_URL = "postgres://u@127.0.0.1:1/x";
process.env.APP_BASE_URL = process.env.NEXT_PUBLIC_APP_URL = "https://app.test";
process.env.FORWARD_ALLOWLIST = "friend@example.com";
process.env.ICS_FEEDS = "Work|https://feed.test/work.ics";
for (const k of ["SMTP_RELAY_URL", "SMTP_RELAY_SECRET", "RELAY_OWNER_USER_ID"]) delete process.env[k];

const USER = "99999999-9999-4999-8999-999999999999";
const MAIL = "11111111-1111-4111-8111-111111111111";
const CAL = "22222222-2222-4222-8222-222222222222";
const UPLOAD = "upload_0123456789";
mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-01T00:00:00Z") });

// ── Database: only the connection is fake, so the real queries are recorded ──
let log = [];
let owned = true;
let dbError = null;
const rows = {
  mail_accounts: {
    id: MAIL, user_id: USER, label: "Home", email: "me@example.com",
    imap_host: "imap.mail.me.com", imap_port: 993, imap_secure: true, imap_user: "mail-user",
    smtp_host: "smtp.mail.me.com", smtp_port: 587, smtp_secure: false, smtp_user: "mail-user",
    signature_html: "<b>Me</b>", writing_style: { tone: "friendly" }, is_default: true,
  },
  calendar_accounts: {
    id: CAL, user_id: USER, label: "Cal", caldav_url: "https://caldav.icloud.com", username: "cal-user",
    is_default: true,
  },
};
class FakePool {
  async query({ text }, params) {
    const [, columns, table, rest] = /^select (.*?) from "(\w+)" (.*)$/.exec(text);
    log.push(`db ${table} ${rest} ${JSON.stringify(params)}`);
    if (dbError) throw dbError;
    const names = [...columns.matchAll(/"(\w+)"/g)].map((m) => m[1]);
    return { rows: owned ? [names.map((n) => rows[table][n] ?? null)] : [] };
  }
}
globalThis.__imapMcpPool = new FakePool();

const { encrypt } = await import("@/lib/crypto");
rows.mail_accounts.imap_password_enc = rows.mail_accounts.smtp_password_enc = encrypt("x");
rows.calendar_accounts.password_enc = encrypt("x");
const { ImapFlow } = await import("imapflow");
const nodemailer = (await import("nodemailer")).default;
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { TOOL_HINTS } = await import("@/lib/mcp/annotations");
const { verifyAttachmentToken } = await import("@/lib/auth/attachmentToken");
const { verifyUploadToken } = await import("@/lib/auth/uploadToken");
const { saveUpload } = await import("@/lib/uploads");
const { buildMcpServer } = await import("@/lib/mcp/server");

// ── Mail server ─────────────────────────────────────────────────────────────
const mail = (headers, ...body) => Buffer.from([...headers, "", ...body, ""].join("\r\n"));
const HEAD = ["To: me@example.com, Bob <bob@example.com>", "Date: Mon, 1 Jan 2024 10:00:00 +0000", "Message-ID: <m1@example.com>"];
const sources = {
  1: mail(
    ["From: Ann <ann@example.com>", "Subject: Plan", ...HEAD, "References: <m0@example.com>", 'Content-Type: multipart/mixed; boundary="b"'],
    "--b", "Content-Type: text/plain", "", "hello", "",
    "--b", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="a.pdf"', "", "data", "",
    "--b", "Content-Type: image/png", 'Content-Disposition: attachment; filename="p.png"', "", "pic", "",
    "--b--",
  ),
  2: mail(["From: Ann Smith", "Subject: No address", ...HEAD], "hello"),
};
const envelope = {
  subject: "Plan", date: new Date("2024-01-01T10:00:00Z"), messageId: "<m1@example.com>",
  from: [{ name: "Ann", address: "ann@example.com" }], to: [{ name: "", address: "me@example.com" }],
};
const box = (path, specialUse) => ({ path, name: path, specialUse, flags: new Set(), delimiter: "/" });
const FOLDERS = [box("INBOX", "\\Inbox"), box("Drafts", "\\Drafts"), box("Sent Messages", "\\Sent"), box("Deleted Messages", "\\Trash"), box("Old")];
let folders;
let imapError;
const imap = {
  connect() {
    this.capabilities = new Map([["MOVE", true], ["UIDPLUS", true]]);
    if (imapError) throw imapError;
  },
  list: () => folders,
  search: () => [1],
  status: () => ({ messages: 0 }),
  fetchOne: (uid) => (sources[uid] ? { uid: Number(uid), source: sources[uid], envelope, flags: new Set() } : false),
  messageMove: () => ({}),
  messageCopy: () => ({}),
  ...Object.fromEntries(
    ["append", "mailboxCreate", "mailboxRename", "mailboxDelete", "messageDelete", "messageFlagsAdd", "messageFlagsRemove"]
      .map((n) => [n, () => true]),
  ),
};
const plain = (v) => (Buffer.isBuffer(v) ? v.toString() : v);
for (const [name, answer] of Object.entries(imap)) {
  mock.method(ImapFlow.prototype, name, async function (...args) {
    log.push(name === "connect" ? `imap connect ${this.options.auth.user}` : `imap ${name} ${JSON.stringify(args.map(plain))}`);
    return answer.apply(this, args);
  });
}
mock.method(ImapFlow.prototype, "logout", async () => {});
mock.method(ImapFlow.prototype, "getMailboxLock", async (folder) => (log.push(`imap open ${folder}`), { release() {} }));
mock.method(ImapFlow.prototype, "fetch", async function* (range) {
  log.push(`imap fetch ${JSON.stringify(range)}`);
  yield { uid: 1, seq: 1, flags: new Set(["\\Seen"]), envelope };
});
let smtpError;
mock.method(nodemailer, "createTransport", (o) => ({
  async sendMail(m) {
    log.push(`smtp ${o.auth.user} ${JSON.stringify(m.envelope)}\n${m.raw}`);
    if (smtpError) throw smtpError;
    return { accepted: m.envelope.to };
  },
  close() {},
}));

// ── Calendar server, feed and relay ─────────────────────────────────────────
const HOST = "https://caldav.icloud.com";
const WORK = "/123/calendars/work/";
const ICS = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:e1", "SUMMARY:Meeting",
  "DTSTART:20270101T100000Z", "DTEND:20270101T110000Z", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");
const xml = (href, props) =>
  new Response(
    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
    { status: 207, headers: { "content-type": "application/xml" } },
  );
let davStatus;
let netError;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const method = (init.method ?? "GET").toUpperCase();
  const headers = Object.fromEntries(new Headers(init.headers));
  const body = typeof init.body === "string" ? init.body : "";
  const user = headers.authorization?.startsWith("Basic ") ? atob(headers.authorization.slice(6)).split(":")[0] : headers.authorization;
  const changes = ["PUT", "DELETE"].includes(method) ? ` if-match=${headers["if-match"]} if-none-match=${headers["if-none-match"]}\n${body}` : "";
  log.push(`http ${method} ${url} ${user ?? "-"}${changes}`);
  if (netError) throw netError;
  if (url.host === "feed.test") return new Response(ICS);
  if (url.host === "relay.test") return Response.json({ outcome: "sent" });
  if (changes) return new Response(null, { status: davStatus, headers: { etag: '"2"' } });
  if (method === "REPORT")
    return xml(`${WORK}e1.ics`, `<d:getetag>"1"</d:getetag><c:calendar-data><![CDATA[${ICS}]]></c:calendar-data>`);
  if (body.includes("current-user-principal"))
    return xml("/", "<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>");
  if (body.includes("calendar-home-set"))
    return xml("/123/principal/", `<c:calendar-home-set><d:href>${HOST}/123/calendars/</d:href></c:calendar-home-set>`);
  if (body.includes("supported-report-set")) return xml(url.pathname, "<d:supported-report-set/>");
  return xml(WORK, '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>');
};

// ── Cases ───────────────────────────────────────────────────────────────────
const m = { account_id: MAIL };
const c = { account_id: CAL };
const msg = { ...m, folder: "INBOX", uid: 1 };
const many = { ...m, folder: "INBOX", uids: [1, 2] };
const move = { ...m, from_folder: "INBOX", to_folder: "Old", uids: [1, 2] };
const cal = { ...c, calendar_url: HOST + WORK };
const event_url = `${HOST}${WORK}e1.ics`;
const win = { time_min: "2027-01-01T00:00:00Z", time_max: "2027-01-02T00:00:00Z" };
const file = { upload_id: UPLOAD };
const lost = { upload_id: "missing_0123456789" };
const friend = ["friend@example.com"];
const relay = { SMTP_RELAY_URL: "https://relay.test", SMTP_RELAY_SECRET: "s", RELAY_OWNER_USER_ID: USER };
const slots = { ...c, calendar_urls: [HOST + WORK], ...win, duration_minutes: 60 };
const draftReply = { ...m, body_text: "ok", reply_to_folder: "INBOX", reply_to_uid: 1 };

// Every tool's normal call. Mail and calendar tools are also run with an
// account that is not the user's, a failing database and a failing server.
const OK = {
  list_accounts: {},
  list_folders: m,
  list_messages: { ...m, limit: 5, since: "2024-01-01", unread_only: true },
  get_message: msg,
  search_messages: { ...m, from: "a", to: "b", subject: "s", body: "t", date_from: "2024-01-01", date_to: "2024-02-01", unread_only: true, limit: 3 },
  send_message: { ...m, to: friend, cc: ["c@example.com"], bcc: ["b@example.com"], subject: "Hi", body_text: "text", body_html: "<p>html</p>", attachments: [file] },
  create_upload_link: { filename: "../lease.pdf", sha256: "AB".repeat(32), content_type: "application/pdf" },
  check_send_status: { request_id: "request_0123456789" },
  save_draft: { ...m, to: friend, cc: ["c@example.com"], bcc: ["b@example.com"], subject: "Hi", body_text: "text", attachments: [file] },
  reply_message: { ...msg, body_text: "thanks", reply_all: true, attachments: [file] },
  forward_message: { ...msg, to: friend, comment_text: "see <this>", attachments: [file] },
  get_thread: msg,
  get_attachment: { ...msg, attachment_index: 0, inline_blob: true },
  mark_read: many,
  mark_unread: many,
  flag_messages: many,
  unflag_messages: many,
  set_flags: { ...many, add: ["$Important"], remove: ["\\Seen"] },
  move_messages: move,
  copy_messages: move,
  delete_messages: many,
  create_folder: { ...m, path: "New" },
  rename_folder: { ...m, from_path: "Old", to_path: "New" },
  delete_folder: { ...m, path: "Old" },
  list_calendar_accounts: {},
  list_calendars: c,
  list_events: { ...cal, ...win, expand_recurring: true },
  get_event: { ...cal, event_url },
  create_event: {
    ...cal, summary: "S", description: "D", location: "L", start: "2027-01-01T10:00:00", end: "2027-01-01T11:00:00", tz: "Europe/Paris",
    attendees: [{ email: "a@example.com" }], organizer_email: "me@example.com", rrule: "FREQ=DAILY",
    reminders: [{ minutes_before: 10, action: "DISPLAY" }], status: "CONFIRMED",
  },
  update_event: {
    ...cal, event_url, etag: '"1"', summary: "S2", description: "D2", location: null, start: "2027-01-01T12:00:00", end: "2027-01-01T13:00:00",
    all_day: false, tz: "Europe/Paris", attendees: [{ email: "a@example.com" }], rrule: "FREQ=DAILY", status: "TENTATIVE",
  },
  delete_event: { ...c, event_url, etag: '"1"' },
  list_subscribed_calendars: {},
  list_subscribed_events: { calendar: "Work", ...win },
  find_free_slots: { ...slots, work_hours: { start: "09:00", end: "12:00", tz: "UTC" } },
};

const CASES = [];
const add = (tool, label, args, setup = {}) => CASES.push({ tool, label, args, setup });
const notOwned = { owned: false };
for (const [tool, args] of Object.entries(OK)) {
  add(tool, "ok", args, tool === "check_send_status" ? { env: relay } : {});
  if (args.account_id) {
    add(tool, "not the user's account", args, notOwned);
    add(tool, "server down", args, { imapError: new Error("mail down"), netError: new Error("calendar down") });
  }
  if (args.account_id || /accounts$/.test(tool)) {
    add(tool, "database down", args, { dbError: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  }
}

// Each tool's own refusals. With `notOwned` the account check would fail too,
// so the message shows which of the two comes first.
const DATES = { time_min: "nope", time_max: "2027-01-02" };
add("list_accounts", "none", {}, notOwned);
add("list_accounts", "a thrown string", {}, { dbError: "odd" });
add("list_folders", "a thrown string", m, { imapError: "odd" });
add("list_messages", "bad date", { ...m, since: "nope" });
add("list_messages", "bad date, not the user's account", { ...m, since: "nope" }, notOwned);
add("search_messages", "bad date", { ...m, date_to: "nope" });
add("search_messages", "bad date, not the user's account", { ...m, date_to: "nope" }, notOwned);
add("get_message", "missing", { ...msg, uid: 9 });
add("send_message", "no body", { ...m, to: friend, subject: "Hi" }, notOwned);
add("send_message", "missing upload", { ...OK.send_message, attachments: [lost] });
add("send_message", "missing upload, not the user's account", { ...OK.send_message, attachments: [lost] }, notOwned);
add("send_message", "SMTP refuses", OK.send_message, { smtpError: new Error("550 no") });
add("send_message", "not the relay's owner", OK.send_message, { env: { ...relay, RELAY_OWNER_USER_ID: MAIL } });
add("check_send_status", "no relay", OK.check_send_status);
add("check_send_status", "not the relay's owner", OK.check_send_status, { env: { ...relay, RELAY_OWNER_USER_ID: MAIL } });
add("check_send_status", "relay down", OK.check_send_status, { env: relay, netError: new Error("relay down") });
add("save_draft", "reply", { ...draftReply, reply_all: true });
add("save_draft", "reply, sender unreadable", { ...draftReply, reply_to_uid: 2 });
add("save_draft", "reply, original missing", { ...draftReply, reply_to_uid: 9 });
add("save_draft", "no body", m, notOwned);
add("save_draft", "half a reply", { ...m, body_text: "x", reply_to_uid: 1 }, notOwned);
add("save_draft", "no Drafts folder", OK.save_draft, { folders: [box("INBOX", "\\Inbox")] });
add("save_draft", "missing upload", { ...OK.save_draft, attachments: [lost] });
add("reply_message", "no body", msg, notOwned);
add("reply_message", "missing", { ...msg, uid: 9, body_text: "x" });
add("reply_message", "sender unreadable", { ...msg, uid: 2, body_text: "x" });
add("reply_message", "missing upload", { ...OK.reply_message, attachments: [lost] });
add("forward_message", "as attachment", { ...msg, to: friend, mode: "attachment", comment_text: "fyi" });
add("forward_message", "missing", { ...msg, uid: 9, to: friend });
for (const field of ["to", "cc", "bcc"]) {
  add("forward_message", `${field} not allowed`, { ...msg, to: friend, [field]: ["x@evil.test"], attachments: [lost] }, notOwned);
}
add("forward_message", "missing upload", { ...OK.forward_message, attachments: [lost] }, notOwned);
add("get_thread", "missing", { ...msg, uid: 9 });
add("get_thread", "full, all folders", { ...msg, full: true, cross_folder: true, max_messages: 2 });
add("get_attachment", "picture", { ...msg, attachment_index: 1, inline_blob: true });
add("get_attachment", "link only", { ...msg, attachment_index: 0 });
add("get_attachment", "missing", { ...msg, attachment_index: 9 });
add("get_attachment", "too large to inline", { ...msg, uid: 3, attachment_index: 0, inline_blob: true, max_size_mb: 1 });
add("set_flags", "nothing to do", many, notOwned);
add("set_flags", "adds \\Deleted", { ...many, add: ["\\Deleted"] });
add("delete_messages", "permanent", { ...many, permanent: true }, notOwned);
add("delete_messages", "already in Trash", { ...many, folder: "Deleted Messages" });
add("delete_messages", "no Trash folder", many, { folders: [box("INBOX", "\\Inbox")] });
add("delete_folder", "INBOX", { ...m, path: "Inbox" }, notOwned);
add("delete_folder", "missing", { ...m, path: "Nope" });
add("list_calendar_accounts", "none", {}, notOwned);
add("list_events", "bad date", { ...cal, ...DATES });
add("list_events", "bad date, not the user's account", { ...cal, ...DATES }, notOwned);
add("list_events", "empty date", { ...cal, ...win, time_max: "" });
add("list_events", "someone else's address", { ...cal, ...win, calendar_url: "https://evil.test/x/" });
add("create_event", "refused", OK.create_event, { davStatus: 403 });
add("update_event", "stale", OK.update_event, { davStatus: 412 });
add("delete_event", "stale", OK.delete_event, { davStatus: 412 });
add("delete_event", "no etag", { ...c, event_url });
add("find_free_slots", "bad date", { ...slots, ...DATES });
add("find_free_slots", "bad date, not the user's account", { ...slots, ...DATES }, notOwned);
add("find_free_slots", "empty date", { ...slots, time_min: "" });
add("list_subscribed_events", "bad date", DATES);
add("list_subscribed_events", "empty date", { ...win, time_min: "" });
add("list_subscribed_events", "backwards", { time_min: win.time_max, time_max: win.time_min });
add("list_subscribed_events", "too long", { ...win, time_max: "2029-01-01" });
add("list_subscribed_events", "no such feed", { ...win, calendar: "Nope" });
add("list_subscribed_events", "no feeds", win, { env: { ICS_FEEDS: "" } });

sources[3] = mail(
  ["From: ann@example.com", "Subject: Big", ...HEAD, 'Content-Type: application/zip', 'Content-Disposition: attachment; filename="big.zip"'],
  "x".repeat(1.6 * 1024 * 1024),
);

// ── Running and comparing ───────────────────────────────────────────────────
const client = new Client({ name: "t", version: "1" });
const [a, b] = InMemoryTransport.createLinkedPair();
await Promise.all([buildMcpServer({ userId: USER }).connect(a), client.connect(b)]);

/** Random values become placeholders; signed links are checked and shown as what they grant. */
function steady(text) {
  const names = new Map([[USER, "USER"], [MAIL, "MAIL"], [CAL, "CAL"]]);
  return text
    .replace(/\/api\/(attachments|uploads)\/([\w.-]+)/g, (_, kind, token) => {
      const grant = (kind === "uploads" ? verifyUploadToken : verifyAttachmentToken)(token);
      assert.ok(grant, `a valid ${kind} link`);
      if (grant.uploadId) names.set(grant.uploadId, "NEW_UPLOAD");
      return `/api/${kind}/<${Object.entries(grant).map(([k, v]) => `${k}=${v}`).join(" ")}>`;
    })
    .replace(/[\w-]{16,}/g, (s) => names.get(s) ?? s)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "RANDOM")
    .replace(/_NmP-[\w-]+/g, "BOUNDARY");
}
const lines = (text) => {
  const all = steady(text).split(/\r?\n/);
  return all.length > 1 ? all : all[0];
};

async function run({ tool, args, setup }) {
  log = [];
  ({ owned = true, dbError = null, imapError = null, netError = null, smtpError = null, davStatus = 201, folders = FOLDERS } = setup);
  const before = { ...process.env };
  Object.assign(process.env, setup.env);
  // The feed is cached for a minute.
  mock.timers.setTime(Date.parse("2027-01-01T00:00:00Z"));
  try {
    const result = await client.callTool({ name: tool, arguments: args });
    const content = result.content.map((i) => (i.type === "text" ? { ...i, text: lines(i.text) } : JSON.parse(steady(JSON.stringify(i)))));
    // A long upload is shown by its hash.
    const did = log.map((l) => (l.length > 20_000 ? createHash("sha256").update(l).digest("hex") : lines(l)));
    return { result: { ...result, content }, did };
  } finally {
    for (const k of Object.keys(setup.env ?? {})) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
  }
}

const FILE = new URL("./tool-contract.json", import.meta.url);
const update = process.env.UPDATE_TOOL_CONTRACT === "1";
const expected = update ? { cases: {} } : JSON.parse(readFileSync(FILE, "utf8"));
const actual = { cases: {} };
const check = (got, want) => update || assert.equal(JSON.stringify(got, null, 1), JSON.stringify(want, null, 1));
if (update) after(() => writeFileSync(FILE, `${JSON.stringify(actual, null, 1)}\n`));

test("tools/list, the server's name and its instructions are unchanged", async () => {
  actual.server = { ...client.getServerVersion(), instructions: client.getInstructions(), capabilities: client.getServerCapabilities() };
  actual.tools = (await client.listTools()).tools;
  check(actual.server, expected.server);
  check(actual.tools, expected.tools);
});

test("every tool has a normal call here, and its hints", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(Object.keys(OK).sort(), names);
  assert.deepEqual(Object.keys(TOOL_HINTS).sort(), names);
});

for (const item of CASES) {
  const id = `${item.tool}: ${item.label}`;
  test(id, async () => {
    // The same file is attached in several cases; one upload serves them all.
    assert.equal(id in actual.cases, false, "case names are unique");
    actual.cases[id] = await run(item);
    check(actual.cases[id], expected.cases[id]);
  });
}

test("no recorded case is left without a test", () => {
  if (!update) assert.deepEqual(Object.keys(actual.cases), Object.keys(expected.cases));
});

for (const [tool, args] of Object.entries(OK).filter(([, x]) => x.account_id)) {
  const mine = args.account_id === MAIL ? "mail_accounts" : "calendar_accounts";
  test(`${tool} looks up the account under this user, and stops when there is none`, async () => {
    const good = await run({ tool, args, setup: {} });
    assert.equal(good.result.isError, undefined);
    const lookup = `db ${mine} where ("${mine}"."id" = $1 and "${mine}"."user_id" = $2) limit $3 ["${mine === "mail_accounts" ? "MAIL" : "CAL"}","USER",1]`;
    assert.equal(good.did[0], lookup, "the account check comes before any mail or calendar traffic");
    const bad = await run({ tool, args, setup: notOwned });
    assert.equal(bad.result.isError, true);
    assert.deepEqual(bad.did, [lookup], "nothing else was contacted");
  });
}

{
  const content = Buffer.from("%PDF");
  saveUpload({ uploadId: UPLOAD, userId: USER, filename: "up.pdf", contentType: "application/pdf", sha256: createHash("sha256").update(content).digest("hex"), content });
}
