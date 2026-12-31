// Finding the messages of a conversation, with a small fake mail server that
// answers searches the way IMAP does: any part of a header matches.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, mock, test } from "node:test";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");
const { ImapFlow } = await import("imapflow");
const { encrypt } = await import("@/lib/crypto");
const { getThread } = await import("@/lib/imap");

const account = { imapHost: "imap.mail.me.com", imapPort: 993, imapSecure: true, imapUser: "u", imapPasswordEnc: encrypt("x") };
let box; // folder -> uid -> { id, refs, day }
let searches;
let answerSearch;
let selected;

const raw = (m) =>
  Buffer.from(
    [m.id && `Message-ID: ${m.id}`, m.parent && `In-Reply-To: ${m.parent}`, m.refs && `References: ${m.refs}`,
      `Date: ${new Date(Date.UTC(2026, 0, m.day ?? 1)).toUTCString()}`, "Subject: s", "", "body", ""].filter((l) => l !== undefined && l !== false).join("\r\n"),
  );
const fetched = (uid) => {
  const m = box[selected]?.[uid];
  if (!m) return false;
  const source = raw(m);
  return {
    uid, source, headers: source.subarray(0, source.indexOf("Subject")),
    envelope: { messageId: m.id, inReplyTo: m.parent, date: new Date(Date.UTC(2026, 0, m.day ?? 1)) },
  };
};
const matches = (m, q) =>
  q.or ? q.or.some((t) => matches(m, t))
  : q.header["message-id"] !== undefined ? (m.id ?? "").includes(q.header["message-id"])
  : (m.refs ?? "").includes(q.header.references);

const P = ImapFlow.prototype;
mock.method(P, "connect", async () => {});
mock.method(P, "logout", async () => {});
mock.method(P, "list", async () => Object.keys(box).map((path) => ({ path, name: path, flags: new Set() })));
mock.method(P, "getMailboxLock", async (path) => ((selected = path), { release() {} }));
mock.method(P, "fetchOne", async (uid) => fetched(Number(uid)));
mock.method(P, "fetch", async function* (range) {
  for (const uid of range.split(",")) if (fetched(Number(uid))) yield fetched(Number(uid));
});
mock.method(P, "search", async (q) => {
  searches.push([selected, q.or ? "all" : "one"]);
  const forced = answerSearch(selected, q);
  if (forced !== undefined) return forced;
  return Object.keys(box[selected]).map(Number).filter((uid) => matches(box[selected][uid], q));
});

beforeEach(() => {
  searches = [];
  answerSearch = () => undefined;
});
const find = async (uid, opts) => {
  const r = await getThread(account, "INBOX", uid, opts);
  return { ...r, found: r.messages.map((m) => `${m.folder} ${m.uid}`) };
};
const count = (folder, kind) => searches.filter(([f, k]) => f === folder && k === kind).length;

test("one search per folder finds the whole conversation, sorted by date", async () => {
  box = {
    INBOX: { 1: { id: "<a@x>", day: 1 }, 2: { id: "<c@x>", refs: "<a@x> <b@x>", day: 3 }, 3: { id: "<z@x>", day: 2 } },
    Sent: { 7: { id: "<b@x>", refs: "<a@x>", day: 2 } },
  };
  const r = await find(2, { crossFolder: true });
  assert.deepEqual(r.found, ["INBOX 1", "Sent 7", "INBOX 2"]);
  assert.deepEqual(r.foldersNotSearched, []);
  assert.equal(searches.length, 2);
});

test("a server that cannot combine is asked one by one in every folder", async () => {
  box = { INBOX: { 1: { id: "<a@x>" }, 2: { id: "<b@x>", refs: "<a@x>", day: 2 } }, Sent: { 3: { id: "<c@x>", refs: "<a@x>", day: 3 } } };
  answerSearch = (_, q) => (q.or ? [] : undefined);
  const r = await find(1, { crossFolder: true });
  assert.deepEqual(r.found, ["INBOX 1", "INBOX 2", "Sent 3"]);
  assert.equal(count("Sent", "all"), 0);
});

test("a folder that refuses the combined search is asked one by one, and only that folder", async () => {
  box = { INBOX: { 1: { id: "<a@x>" } }, Bad: { 2: { id: "<b@x>", refs: "<a@x>", day: 2 } }, Good: { 3: { id: "<c@x>", refs: "<a@x>", day: 3 } } };
  answerSearch = (f, q) => (f === "Bad" && q.or ? false : undefined);
  const r = await find(1, { crossFolder: true });
  assert.deepEqual(r.found, ["INBOX 1", "Bad 2", "Good 3"]);
  assert.deepEqual(r.foldersNotSearched, []);
  assert.deepEqual([count("Good", "all"), count("Good", "one")], [1, 0]);
});

test("a folder that refuses everything is named and soon left", async () => {
  const refs = Array.from({ length: 30 }, (_, i) => `<r${i}@x>`).join(" ");
  box = { INBOX: { 1: { id: "<a@x>", refs } }, Bad: { 2: { id: "<b@x>", refs: "<a@x>" } }, Good: { 3: { id: "<c@x>", refs: "<a@x>", day: 3 } } };
  answerSearch = (f) => (f === "Bad" ? false : undefined);
  const r = await find(1, { crossFolder: true });
  assert.deepEqual(r.found, ["INBOX 1", "Good 3"]);
  assert.deepEqual(r.foldersNotSearched, ["Bad"]);
  // Three different ids, each asked in both headers until the third is refused.
  assert.equal(count("Bad", "one"), 5);
  assert.equal(count("Good", "one"), 0);
});

test("a folder that breaks is named, and the others are searched as usual", async () => {
  box = { INBOX: { 1: { id: "<a@x>" } }, Bad: { 2: { id: "<b@x>" } }, Good: { 3: { id: "<c@x>", refs: "<a@x>", day: 3 } } };
  answerSearch = (f) => {
    if (f === "Bad") throw new Error("no");
  };
  const r = await find(1, { crossFolder: true });
  assert.deepEqual(r.found, ["INBOX 1", "Good 3"]);
  assert.deepEqual(r.foldersNotSearched, ["Bad"]);
  assert.equal(searches.length, 3);
});

test("a Message-ID without brackets is found from both ends", async () => {
  box = { INBOX: { 1: { id: "abcdef@x" }, 2: { id: "<b@x>", refs: "<abcdef@x>", day: 2 }, 3: { id: "<c@x>", refs: "abcdef@x", day: 3 } } };
  for (const uid of [1, 2]) {
    const r = await find(uid);
    assert.ok(["INBOX 1", "INBOX 2"].every((m) => r.found.includes(m)), `${uid}: ${r.found}`);
  }
  assert.deepEqual((await find(1)).found, ["INBOX 1", "INBOX 2", "INBOX 3"]);
  assert.ok((await find(3)).found.includes("INBOX 1"));
});

test("part of another mail's id brings nothing in", async () => {
  box = {
    INBOX: {
      1: { id: "<a@x>", refs: "<root@mail.example>" },
      2: { id: "<9.root@mail.example>", day: 2 },
      3: { id: "<d@x>", refs: "<9.root@mail.example>", day: 3 },
      4: { id: "root@mail.example", day: 4 },
    },
  };
  assert.deepEqual((await find(1)).found, ["INBOX 1", "INBOX 4"]);
});

test("an id that differs only in capitals is the same id", async () => {
  box = { INBOX: { 1: { id: "<ABCDEF@Mail.Example>" }, 2: { id: "<b@mail.example>", refs: "<ABCDEF@mail.example>", day: 2 } } };
  answerSearch = (f, q) => {
    const has = (m, t) => Object.entries(t.header).every(([k, v]) => ((k === "references" ? m.refs : m.id) ?? "").toLowerCase().includes(v.toLowerCase()));
    return Object.keys(box[f]).map(Number).filter((u) => (q.or ?? [q]).some((t) => has(box[f][u], t)));
  };
  assert.deepEqual((await find(1)).found, ["INBOX 1", "INBOX 2"]);
});

test("too many messages: the anchor and the newest stay, copies are not counted", async () => {
  const old = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i + 1, { id: `<m${i}@x>`, refs: "<m0@x>", day: i + 1 }]));
  box = { INBOX: old, Archive: { 1: { id: "<n@x>", refs: "<m0@x>", day: 28 }, 2: { id: "<m19@x>", refs: "<m0@x>", day: 20 } } };
  const r = await find(3, { crossFolder: true, maxMessages: 4 });
  assert.deepEqual(r.found, ["INBOX 3", "INBOX 19", "INBOX 20", "Archive 1"]);
  assert.equal(r.truncated, true);
  assert.equal((await find(3, { crossFolder: true, maxMessages: 21 })).truncated, false);
  assert.deepEqual((await find(3, { maxMessages: 1 })).found, ["INBOX 3"]);
});

test("400,000 references do not break the lookup", { timeout: 30_000 }, async () => {
  const refs = `<a@x> ${"q ".repeat(400_000)}<z@x>`;
  box = { INBOX: { 1: { id: "<a@x>" }, 2: { id: "<b@x>", refs, day: 2 } } };
  for (const uid of [1, 2]) assert.deepEqual((await find(uid)).found, ["INBOX 1", "INBOX 2"]);
});
