import "./hooks.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");
const { signUploadToken, verifyUploadToken } = await import("@/lib/auth/uploadToken");
const { signAttachmentToken, verifyAttachmentToken } = await import("@/lib/auth/attachmentToken");
const U = await import("@/lib/uploads");
const { toOutgoing } = await import("@/lib/mcp/attachments");
const { GET, POST, PUT } = await import("../src/app/api/uploads/[token]/route.ts");

const sha = (b) => createHash("sha256").update(b).digest("hex");
const store = globalThis.__mailUploads;
beforeEach(() => { store.files.clear(); store.receiving.clear(); });

function link(content, extra = {}, ttl) {
  const uploadId = U.newUploadId();
  const token = signUploadToken({ uploadId, userId: "u1", filename: "a.pdf", sha256: sha(content), ...extra }, ttl);
  return { uploadId, token, ctx: { params: Promise.resolve({ token }) } };
}
const url = "https://app.test/api/uploads/x";
const form = (content) => {
  const f = new FormData();
  f.append("file", new Blob([content]), "made-up-name.pdf");
  return new Request(url, { method: "POST", body: f });
};
const put = (content) => new Request(url, { method: "PUT", body: content });

test("form upload arrives byte for byte and keeps the announced name", async () => {
  const c = randomBytes(300_000);
  const l = link(c);
  const res = await POST(form(c), l.ctx);
  assert.equal(res.status, 200);
  const f = U.requireUpload("u1", l.uploadId);
  assert.ok(f.content.equals(c));
  assert.equal(f.filename, "a.pdf");
});

test("raw PUT works, up to exactly the limit", async () => {
  const c = randomBytes(U.MAX_UPLOAD_BYTES);
  const l = link(c);
  assert.equal((await PUT(put(c), l.ctx)).status, 200);
  assert.ok(U.requireUpload("u1", l.uploadId).content.equals(c));
});

test("largest file also fits through the form", async () => {
  const c = randomBytes(U.MAX_UPLOAD_BYTES);
  const l = link(c);
  assert.equal((await POST(form(c), l.ctx)).status, 200);
});

test("one byte over the limit is refused, with and without a length header", async () => {
  const c = randomBytes(U.MAX_UPLOAD_BYTES + 1);
  assert.equal((await PUT(put(c), link(c).ctx)).status, 413);
  assert.equal((await POST(form(c), link(c).ctx)).status, 413);
  const declared = new Request(url, { method: "PUT", body: "x", headers: { "content-length": String(U.MAX_UPLOAD_BYTES + 1) } });
  assert.equal((await PUT(declared, link(c).ctx)).status, 413);
});

test("a stream with no length stops at the limit instead of being read whole", async () => {
  let sent = 0;
  const body = new ReadableStream({ pull(ctl) { sent += 1 << 20; ctl.enqueue(new Uint8Array(1 << 20)); } });
  await assert.rejects(U.readCapped(body, 3 << 20), (e) => e.status === 413);
  assert.ok(sent <= 6 << 20, `read ${sent}`);
});

test("a stalled upload times out", async () => {
  const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(5)); } });
  await assert.rejects(U.readCapped(body, 100, 30), (e) => e.status === 408);
});

test("a different file is refused and nothing is kept", async () => {
  const l = link(Buffer.from("good"));
  assert.equal((await PUT(put("evil"), l.ctx)).status, 422);
  assert.throws(() => U.requireUpload("u1", l.uploadId), /upload the file again/);
  assert.equal(store.receiving.size, 0);
  // The right file still gets through afterwards.
  assert.equal((await PUT(put("good"), l.ctx)).status, 200);
});

test("a link works once", async () => {
  const l = link(Buffer.from("x"));
  assert.equal((await PUT(put("x"), l.ctx)).status, 200);
  assert.equal((await PUT(put("x"), l.ctx)).status, 409);
});

test("empty or missing files are refused", async () => {
  assert.equal((await PUT(put(""), link(Buffer.alloc(0)).ctx)).status, 400);
  const f = new FormData(); f.append("file", "just text");
  assert.equal((await POST(new Request(url, { method: "POST", body: f }), link(Buffer.from("x")).ctx)).status, 400);
  assert.equal((await POST(new Request(url, { method: "POST", body: "junk", headers: { "content-type": "text/plain" } }), link(Buffer.from("x")).ctx)).status, 400);
});

test("expired, altered and foreign tokens are refused before the body is read", async () => {
  const c = Buffer.from("x");
  const good = link(c).token;
  const [b, s] = good.split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, "base64url")), userId: "u2" })).toString("base64url");
  const att = signAttachmentToken({ userId: "u1", accountId: "a", folder: "INBOX", uid: 1, index: 0 });
  for (const t of [link(c, {}, -5).token, `${forged}.${s}`, `${b}.${s}.${s}`, `${b}.`, b, "", "a.b", att]) {
    assert.equal(verifyUploadToken(t), null);
    let touched = false;
    const req = { headers: new Headers(), get body() { touched = true; return null; } };
    const ctx = { params: Promise.resolve({ token: t }) };
    assert.equal((await PUT(req, ctx)).status, 403);
    assert.equal((await POST(req, ctx)).status, 403);
    assert.equal((await GET(req, ctx)).status, 403);
    assert.equal(touched, false);
  }
  assert.equal(verifyAttachmentToken(good), null, "an upload token can't download mail");
});

test("another user can't attach the file", async () => {
  const l = link(Buffer.from("x"));
  await PUT(put("x"), l.ctx);
  assert.throws(() => U.requireUpload("u2", l.uploadId), /no file is waiting/);
});

test("files expire", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const l = link(Buffer.from("x"));
  await PUT(put("x"), l.ctx);
  t.mock.timers.tick(U.UPLOAD_TTL_MS + 1);
  assert.throws(() => U.requireUpload("u1", l.uploadId), /expired/);
  assert.equal(store.files.size, 0);
});

test("a user's oldest file makes room, other users' files stay, the total is capped", () => {
  const big = Buffer.alloc(U.MAX_UPLOAD_BYTES, 1);
  const h = sha(big);
  const add = (userId) => { const uploadId = U.newUploadId(); U.saveUpload({ uploadId, userId, filename: "f", sha256: h, content: big }); return uploadId; };
  const other = add("u2");
  const [a, b, c] = [add("u1"), add("u1"), add("u1")];
  assert.throws(() => U.requireUpload("u1", a));
  for (const id of [b, c]) U.requireUpload("u1", id);
  U.requireUpload("u2", other);
  add("u3");
  assert.throws(() => add("u4"), (e) => e.status === 503);
});

test("a refused file does not push out an earlier one", () => {
  const add = (userId, n) => { const content = Buffer.alloc(n, 1); const uploadId = U.newUploadId(); U.saveUpload({ uploadId, userId, filename: "f", sha256: sha(content), content }); return uploadId; };
  const M = 1 << 20;
  const first = add("u1", 4 * M);
  add("u1", 14 * M);
  add("u2", 14 * M); add("u2", 14 * M); add("u3", 10 * M);
  assert.throws(() => add("u1", 14 * M), (e) => e.status === 503);
  U.requireUpload("u1", first);
});

test("attachments: uploaded file, base64 as before, and unclear ones refused", async () => {
  const c = randomBytes(1000);
  const l = link(c, { contentType: "application/pdf" });
  await PUT(put(c), l.ctx);
  const [up] = toOutgoing("u1", [{ upload_id: l.uploadId }]);
  assert.ok(up.content.equals(c));
  assert.equal(up.filename, "a.pdf");
  assert.equal(up.contentType, "application/pdf");
  assert.equal(toOutgoing("u1", [{ upload_id: l.uploadId, filename: "b/new.pdf" }])[0].filename, "new.pdf");
  assert.throws(() => toOutgoing("u2", [{ upload_id: l.uploadId }]), /no file is waiting/);
  assert.deepEqual(
    toOutgoing("u1", [{ filename: "t.txt", content_base64: "aGk=", content_type: "text/plain", content_id: "x", is_inline: true }]),
    [{ filename: "t.txt", contentBase64: "aGk=", contentType: "text/plain", contentId: "x", isInline: true }],
  );
  assert.throws(() => toOutgoing("u1", [{ filename: "t" }]), /exactly one/);
  assert.throws(() => toOutgoing("u1", [{ upload_id: l.uploadId, content_base64: "aGk=" }]), /exactly one/);
  assert.throws(() => toOutgoing("u1", [{ content_base64: "aGk=" }]), /filename is required/);
  assert.equal(toOutgoing("u1", []), undefined);
});

test("only a few uploads are received at once", () => {
  const ends = [1, 2].map(() => U.beginUpload(U.newUploadId()));
  assert.throws(() => U.beginUpload(U.newUploadId()), (e) => e.status === 503);
  ends[0]();
  U.beginUpload(U.newUploadId())();
});

test("the page escapes the name and locks itself down", async () => {
  const l = link(Buffer.from("x"), { filename: "<img src=x onerror=alert(1)>.pdf" });
  const res = await GET(new Request(url), l.ctx);
  const html = await res.text();
  assert.ok(!html.includes("<img"));
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
});

test("cleanFilename", () => {
  assert.equal(U.cleanFilename("../../etc/passwd"), "passwd");
  assert.equal(U.cleanFilename("C:\\x\\r\u00e9sum\u00e9.pdf"), "r\u00e9sum\u00e9.pdf");
  assert.equal(U.cleanFilename("a\r\nBcc: x.pdf"), "aBcc: x.pdf");
  assert.equal(U.cleanFilename("a\u202efdp.exe"), "afdp.exe");
  assert.equal(U.cleanFilename(".."), "attachment");
});
