import assert from "node:assert/strict";
import { sendMail, saveDraft, testSmtpConnection, SendFailedError } from "@/lib/smtp";
import { toSmtpData } from "@/lib/relay";
import { calls } from "@/lib/imap"; // stubbed: see run.sh

const OWNER = "11111111-2222-4333-8444-555555555555";
const acc = { userId: OWNER, smtpHost: "smtp.mail.me.com", smtpPort: 587, smtpSecure: false, smtpUser: "u", smtpPasswordEnc: "x", email: "u@icloud.com", fromName: "Colin", signatureHtml: null };
const realFetch = globalThis.fetch;
let reqs: { url: string; headers: Record<string, string>; body?: Buffer }[] = [];
let script: ((url: string) => Response | Error)[] = [];
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  reqs.push({ url, headers: init.headers as Record<string, string>, body: init.body ? Buffer.from(init.body as Uint8Array) : undefined });
  const r = script.shift()!(url);
  if (r instanceof Error) throw r;
  return r;
}) as typeof fetch;
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
function reset() { reqs = []; script = []; calls.length = 0; }
let n = 0;
const msg = (extra: object = {}) => ({ to: ["a@b.com"], bcc: ["hid@x.com"], subject: "t" + n++, text: "line\n.dot\nend", ...extra });

process.env.SMTP_RELAY_URL = "https://relay.example.workers.dev/";
process.env.SMTP_RELAY_SECRET = "s3cret";
process.env.RELAY_OWNER_USER_ID = OWNER;

// dot stuffing
assert.equal(toSmtpData(Buffer.from("a\n.b\r\nc\rd")).toString(), "a\r\n..b\r\nc\r\nd\r\n");
assert.equal(toSmtpData(Buffer.from(".x\r\n")).toString(), "..x\r\n");

// 1. sent
reset(); script.push(() => J({ outcome: "sent", smtpCode: 250, detail: "250 ok" }));
let m = msg();
const r1 = await sendMail(acc as never, m);
assert.equal(r1.via, "relay");
assert.equal(reqs[0].url, "https://relay.example.workers.dev/send");
assert.equal(reqs[0].headers["x-relay-rcpt-to"], "a@b.com,hid@x.com");
assert.ok(!/^Bcc:/mi.test(reqs[0].body!.toString()), "no Bcc on the wire");
assert.ok(reqs[0].body!.toString().includes("\r\n..dot\r\n"), "dot stuffed");
assert.equal(calls[0].fn, "sent");
assert.ok(/^Bcc: hid@x.com/mi.test(calls[0].raw), "Bcc kept in Sent copy");

// 2. duplicate refused, then allowed with confirmResend
reset();
await assert.rejects(sendMail(acc as never, m), /already sent/);
assert.equal(reqs.length, 0);
script.push(() => J({ outcome: "sent" }));
await sendMail(acc as never, { ...m, confirmResend: true });
assert.equal(reqs.length, 1);

// 3. not_sent -> Drafts with Bcc
reset(); script.push(() => J({ outcome: "not_sent", detail: "535 bad password" }));
m = msg();
await assert.rejects(sendMail(acc as never, m), (e: unknown) => e instanceof SendFailedError && e.outcome === "not_sent" && /^Not sent: 535 bad password/.test(e.message) && /Drafts/.test(e.message));
assert.equal(calls[0].fn, "drafts");
assert.ok(/^Bcc:/mi.test(calls[0].raw));
// not_sent can be retried without confirm
script.push(() => J({ outcome: "sent" }));
await sendMail(acc as never, m);

// 4. network reset -> status says sent
reset();
script.push(() => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } }));
script.push((u) => { assert.match(u, /\/status\//); return J({ outcome: "sent", smtpCode: 250 }); });
const r4 = await sendMail(acc as never, msg());
assert.equal(r4.via, "relay");
assert.equal(calls[0].fn, "sent");

// 5. DNS failure -> not_sent without status poll
reset();
script.push(() => Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }));
await assert.rejects(sendMail(acc as never, msg()), /Not sent: could not reach the relay/);
assert.equal(reqs.length, 1);

// 6. 502 then status unknown -> unknown folder, then duplicate refused
reset();
m = msg();
script.push(() => new Response("<html>bad gateway</html>", { status: 502 }));
script.push(() => J({ outcome: "unknown", detail: "no reply after the end of the message" }));
await assert.rejects(sendMail(acc as never, m), (e: unknown) => e instanceof SendFailedError && e.outcome === "unknown" && /^Send status unknown/.test(e.message));
assert.equal(calls[0].fn, "named:Send Status Unknown");
assert.deepEqual(calls[0].extra, ["\\Seen", "\\Flagged"]);
await assert.rejects(sendMail(acc as never, m), /may already have gone out/);

// 7. status not_found -> not_sent
reset();
script.push(() => Object.assign(new Error("aborted"), { name: "TimeoutError" }));
script.push(() => J({ outcome: "not_sent", stage: "received", detail: "the relay never started this send" }));
await assert.rejects(sendMail(acc as never, msg()), /Not sent: the relay never started this send/);

// 7b. pending then sent: keeps polling
reset();
script.push(() => Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }));
script.push(() => J({ outcome: "pending" }));
script.push(() => J({ outcome: "sent", smtpCode: 250 }));
const r7 = await sendMail(acc as never, msg());
assert.equal(r7.via, "relay");
assert.equal(reqs.length, 3);

// 7c. 8-bit flag
reset(); script.push(() => J({ outcome: "sent" }));
await sendMail(acc as never, msg({ text: "caf\u00e9" }));
assert.equal(reqs[0].headers["x-relay-8bit"], "0", "nodemailer encodes text as QP, so still 7-bit");

// 8. 401 -> not_sent naming the secret
reset(); script.push(() => J({ error: "unauthorized" }, 401));
await assert.rejects(sendMail(acc as never, msg()), /SMTP_RELAY_SECRET/);

// 9. only one var set -> not_sent, Drafts, no network
reset(); delete process.env.SMTP_RELAY_SECRET;
await assert.rejects(sendMail(acc as never, msg()), /SMTP_RELAY_SECRET is not set/);
assert.equal(reqs.length, 0); assert.equal(calls[0].fn, "drafts");
process.env.SMTP_RELAY_SECRET = "s3cret";

// 10. too big -> not_sent before network
reset();
await assert.rejects(sendMail(acc as never, msg({ attachments: [{ filename: "big.bin", content: Buffer.alloc(16 * 1024 * 1024, 7) }] })), /20 MB/);
assert.equal(reqs.length, 0);

// 11. saveDraft keeps Bcc
reset();
await saveDraft(acc as never, msg());
assert.ok(/^Bcc: hid@x.com/mi.test(calls[0].raw));

// 12. only the owner may use the relay: no request at all, draft keeps Bcc
async function refused(who: object, why: RegExp, extra: object) {
  reset();
  await assert.rejects(sendMail(who as never, extra as never), (e: unknown) => e instanceof SendFailedError && e.outcome === "not_sent" && why.test(e.message) && /^Not sent: /.test(e.message) && /Drafts/.test(e.message));
  assert.equal(reqs.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fn, "drafts");
  assert.ok(/^Bcc: hid@x.com/mi.test(calls[0].raw));
  await assert.rejects(testSmtpConnection(who as never), why);
  assert.equal(reqs.length, 0);
}
const notOwner = /only sends for the server's owner/;
m = msg();
// same email address as the owner, another user
await refused({ ...acc, userId: "99999999-2222-4333-8444-555555555555" }, notOwner, m);
await refused({ ...acc, userId: undefined }, notOwner, m);
await refused({ ...acc, userId: "" }, notOwner, m);
// the refusal does not count as a send: the owner can send the same message
reset(); script.push(() => J({ outcome: "sent" }));
await sendMail(acc as never, m);

// 13. owner ID missing or wrong: nobody sends
delete process.env.RELAY_OWNER_USER_ID;
await refused(acc, /incomplete \(RELAY_OWNER_USER_ID is not set\)/, msg());
process.env.RELAY_OWNER_USER_ID = "  ";
await refused(acc, /RELAY_OWNER_USER_ID is not set/, msg());
process.env.RELAY_OWNER_USER_ID = "user_2abcSECRET";
await refused(acc, /is not a user ID/, msg());
await assert.rejects(testSmtpConnection(acc as never), (e: unknown) => !(e as Error).message.includes("SECRET"));

// 14. spaces and capitals are ignored; the Test button reaches the relay
process.env.RELAY_OWNER_USER_ID = `  ${OWNER.toUpperCase()}\n`;
reset(); script.push(() => J({ ok: true }));
await testSmtpConnection(acc as never);
assert.match(reqs[0].url, /\/verify$/);

globalThis.fetch = realFetch;
console.log("ALL APP TESTS PASSED");
