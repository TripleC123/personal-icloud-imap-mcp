import { test } from "node:test";
import assert from "node:assert/strict";
import { send, verify, checkDataPayload, type SocketLike, type SmtpParams, type Stage } from "../src/smtp.ts";
import { checkFrom, parseRcpts, headerAddresses } from "../src/envelope.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

type Handler = (line: string, ctx: { tls: boolean; inData: boolean }) => string | null | "hang" | "close";

/** Fake SMTP server driven by a handler that maps each command to a reply. */
function fakeServer(handler: Handler, opts: { greeting?: string; extraAfterStarttls?: string } = {}) {
  const log: string[] = [];
  let tls = false;
  function makeSock(): SocketLike {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
    let pending = "";
    let inData = false;
    const push = (s: string) => ctrl.enqueue(enc.encode(s));
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        pending += dec.decode(chunk);
        for (;;) {
          if (inData) {
            const end = pending.indexOf("\r\n.\r\n");
            const startEnd = pending.startsWith(".\r\n");
            if (end === -1 && !startEnd) return;
            const idx = startEnd ? 0 : end + 2;
            log.push(`DATA(${idx} bytes)`);
            pending = pending.slice(idx + 3);
            inData = false;
            const r = handler(".", { tls, inData: true });
            if (r === "close") ctrl.close();
            else if (r && r !== "hang") push(r);
            continue;
          }
          const i = pending.indexOf("\r\n");
          if (i === -1) return;
          const line = pending.slice(0, i);
          pending = pending.slice(i + 2);
          log.push(line.startsWith("AUTH PLAIN") ? "AUTH PLAIN ***" : line);
          const r = handler(line, { tls, inData: false });
          if (line === "DATA" && r?.startsWith("354")) inData = true;
          if (r === "close") { ctrl.close(); return; }
          if (r && r !== "hang") push(line === "STARTTLS" && opts.extraAfterStarttls ? r + opts.extraAfterStarttls : r);
        }
      },
    });
    return {
      readable,
      writable,
      close() { try { ctrl.close(); } catch { /* */ } },
      startTls() {
        tls = true;
        return makeSock();
      },
    };
  }
  return {
    log,
    open: () => {
      const s = makeSock();
      // greeting
      queueMicrotask(() => {
        (s.readable as unknown as { _g?: boolean });
      });
      const origReadable = s.readable;
      const greeting = opts.greeting ?? "220 test ESMTP\r\n";
      const r = new ReadableStream<Uint8Array>({
        async start(c) { c.enqueue(enc.encode(greeting)); },
        async pull(c) {
          const reader = (r as unknown as { _rd?: ReadableStreamDefaultReader<Uint8Array> })._rd ??= origReadable.getReader();
          const { done, value } = await reader.read();
          if (done) c.close(); else c.enqueue(value);
        },
      });
      return { ...s, readable: r, startTls: s.startTls, close: s.close };
    },
  };
}

function okHandler(overrides: Partial<Record<string, string | "hang" | "close">> = {}): Handler {
  return (line, { tls }) => {
    const key = line.split(/[ :]/)[0].toUpperCase();
    if (line === "." && overrides["."] !== undefined) return overrides["."]!;
    if (overrides[line] !== undefined) return overrides[line]!;
    if (overrides[key] !== undefined) return overrides[key]!;
    switch (key) {
      case "EHLO":
        return tls ? "250-smtp\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME\r\n" : "250-smtp\r\n250-STARTTLS\r\n250 8BITMIME\r\n";
      case "STARTTLS": return "220 go ahead\r\n";
      case "AUTH": return "235 ok\r\n";
      case "MAIL": return "250 ok\r\n";
      case "RCPT": return "250 ok\r\n";
      case "DATA": return "354 go\r\n";
      case ".": return "250 2.0.0 queued\r\n";
      case "RSET": return "250 ok\r\n";
      case "QUIT": return "221 bye\r\n";
      default: return "500 what\r\n";
    }
  };
}

function params(open: () => SocketLike, stages?: Stage[], extra: Partial<SmtpParams> = {}): SmtpParams {
  return {
    open, host: "smtp.example.com", ehloName: "relay.test", user: "u@icloud.com", pass: "p",
    setupTimeoutMs: 500, finalTimeoutMs: 500,
    onStage: async (s) => { stages?.push(s); },
    ...extra,
  };
}

const MSG = enc.encode("From: u@icloud.com\r\nTo: a@b.com\r\nSubject: hi\r\n\r\nhello\r\n..dot line\r\n");

test("happy path sends", async () => {
  const srv = fakeServer(okHandler());
  const stages: Stage[] = [];
  const r = await send(params(srv.open, stages), "u@icloud.com", ["a@b.com", "c@d.com"], MSG);
  assert.equal(r.outcome, "sent");
  assert.deepEqual(stages, ["connected", "authed", "data_started", "terminator_attempted"]);
  assert.equal(r.stage, "final_reply");
  assert.ok(srv.log.includes("STARTTLS"));
  assert.equal(srv.log.filter((l) => l.startsWith("EHLO")).length, 2);
  assert.ok(srv.log.includes("RCPT TO:<c@d.com>"));
});

test("no STARTTLS offered is not_sent", async () => {
  const srv = fakeServer(okHandler({ EHLO: "250-smtp\r\n250 AUTH PLAIN\r\n" }));
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "not_sent");
  assert.match(r.detail, /STARTTLS/);
});

test("data injected after STARTTLS is refused", async () => {
  const srv = fakeServer(okHandler(), { extraAfterStarttls: "250 injected\r\n" });
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "not_sent");
  assert.match(r.detail, /unexpected data after STARTTLS/);
});

test("bad password is not_sent", async () => {
  const srv = fakeServer(okHandler({ AUTH: "535 5.7.8 bad credentials\r\n" }));
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "not_sent");
  assert.equal(r.smtpCode, 535);
});

test("one refused recipient sends nothing", async () => {
  const srv = fakeServer(okHandler({ "RCPT TO:<bad@x.com>": "550 no such user\r\n" }));
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com", "bad@x.com"], MSG);
  assert.equal(r.outcome, "not_sent");
  assert.ok(srv.log.includes("RSET"));
  assert.ok(!srv.log.includes("DATA"));
});

test("421 at greeting is not_sent", async () => {
  const srv = fakeServer(okHandler(), { greeting: "421 busy\r\n" });
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "not_sent");
});

test("rejected after the dot is not_sent", async () => {
  const srv = fakeServer(okHandler({ ".": "554 5.7.1 spam\r\n" }));
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "not_sent");
  assert.equal(r.smtpCode, 554);
});

test("no reply after the dot is unknown", async () => {
  const srv = fakeServer(okHandler({ ".": "hang" }));
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "unknown");
  assert.equal(r.stage, "terminator_attempted");
});

test("connection closed after the dot is unknown", async () => {
  const srv = fakeServer(okHandler({ ".": "close" }));
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "unknown");
});

test("timeout before DATA is not_sent", async () => {
  const srv = fakeServer(okHandler({ MAIL: "hang" }));
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "not_sent");
  assert.match(r.detail, /timed out/);
});

test("log failure before the dot means the dot is never written", async () => {
  const srv = fakeServer(okHandler());
  const r = await send(
    params(srv.open, undefined, { onStage: async (s) => { if (s === "terminator_attempted") throw new Error("log down"); } }),
    "u@icloud.com", ["a@b.com"], MSG,
  );
  assert.equal(r.outcome, "not_sent");
  assert.ok(!srv.log.some((l) => l.startsWith("DATA(")));
});

test("split multiline replies are read whole", async () => {
  const srv = fakeServer(okHandler({ ".": "250-part one\r\n250 part two\r\n" }));
  const r = await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "sent");
});

test("8BITMIME is requested only for 8-bit bodies", async () => {
  const srv = fakeServer(okHandler());
  await send(params(srv.open), "u@icloud.com", ["a@b.com"], MSG, { eightBit: true });
  assert.ok(srv.log.includes("MAIL FROM:<u@icloud.com> BODY=8BITMIME"));
  const srv2 = fakeServer(okHandler());
  await send(params(srv2.open), "u@icloud.com", ["a@b.com"], MSG);
  assert.ok(srv2.log.includes("MAIL FROM:<u@icloud.com>"));
});

test("too slow before the dot stops without sending", async () => {
  const srv = fakeServer(okHandler());
  const r = await send(
    params(srv.open, undefined, { maxBeforeDotMs: 0, onStage: async () => { await new Promise((x) => setTimeout(x, 5)); } }),
    "u@icloud.com", ["a@b.com"], MSG,
  );
  assert.equal(r.outcome, "not_sent");
  assert.ok(!srv.log.some((l) => l.startsWith("DATA(")));
});

test("a hanging QUIT does not delay a sent result", async () => {
  const srv = fakeServer(okHandler({ QUIT: "hang" }));
  let bg: Promise<unknown> | undefined;
  const t = Date.now();
  const r = await send(params(srv.open, undefined, { background: (p) => { bg = p; } }), "u@icloud.com", ["a@b.com"], MSG);
  assert.equal(r.outcome, "sent");
  assert.ok(Date.now() - t < 1000);
  await bg;
});

test("verify signs in", async () => {
  const srv = fakeServer(okHandler());
  const r = await verify(params(srv.open));
  assert.equal(r.ok, true);
  assert.ok(srv.log.includes("QUIT"));
});

test("payload checks", () => {
  assert.equal(checkDataPayload(MSG), null);
  assert.match(checkDataPayload(enc.encode("a\r\n.\r\nb\r\n"))!, /end-of-data/);
  assert.match(checkDataPayload(enc.encode("a\r\nb"))!, /CRLF/);
  assert.match(checkDataPayload(enc.encode(".\r\nb\r\n"))!, /end-of-data/);
});

test("From checks", () => {
  const h = (s: string) => enc.encode(s + "\r\n\r\nbody\r\n");
  assert.equal(checkFrom(h('From: "Colin, C" <u@icloud.com>'), "U@iCloud.com"), null);
  assert.equal(checkFrom(h("From: Colin\r\n <u@icloud.com>"), "u@icloud.com"), null);
  assert.ok(checkFrom(h("From: x@evil.com"), "u@icloud.com"));
  assert.ok(checkFrom(h("From: u@icloud.com, x@evil.com"), "u@icloud.com"));
  assert.ok(checkFrom(h("From: u@icloud.com\r\nFrom: u@icloud.com"), "u@icloud.com"));
  assert.ok(checkFrom(h("From: u@icloud.com\r\nSender: x@evil.com"), "u@icloud.com"));
  assert.equal(checkFrom(h('From: "x@evil.com" <u@icloud.com>'), "u@icloud.com"), null);
  assert.deepEqual(headerAddresses("a (c@d.com) <e@f.com>"), ["e@f.com"]);
});

test("recipient parsing dedupes and validates", () => {
  assert.deepEqual(parseRcpts("a@b.com, A@B.com ,c@d.com", 10), ["a@b.com", "c@d.com"]);
  assert.equal(typeof parseRcpts("a@b.com\r\nRSET", 10), "string");
  assert.equal(typeof parseRcpts("<a@b.com>", 10), "string");
  assert.equal(typeof parseRcpts("a@b.com,c@d.com", 1), "string");
});
