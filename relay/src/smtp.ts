/**
 * Minimal SMTP submission client (RFC 5321 + STARTTLS + AUTH) for one message.
 *
 * The outcome is what matters most:
 *  - "sent"      the server answered 250 to the end-of-data dot.
 *  - "not_sent"  we know the message was not accepted: something failed before
 *                the end-of-data dot was written, or the server answered the
 *                dot with a 4xx/5xx.
 *  - "unknown"   the dot may have reached the server but no clear answer came
 *                back (timeout, reset). The message may or may not be out.
 *
 * The socket layer is injected so the logic can be tested with a fake.
 */

export type Outcome = "sent" | "not_sent" | "unknown";

export type Stage =
  | "received"
  | "connected"
  | "authed"
  | "data_started"
  | "terminator_attempted"
  | "final_reply";

export interface SmtpResult {
  outcome: Outcome;
  stage: Stage;
  smtpCode: number | null;
  detail: string;
}

/** Byte streams of one TCP connection, before or after TLS. */
export interface Duplex {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface SocketLike extends Duplex {
  close(): Promise<void> | void;
  /** Upgrade to TLS. Called only with both streams unlocked. */
  startTls(opts: { expectedServerHostname: string }): SocketLike;
}

export interface SmtpParams {
  open: () => SocketLike;
  /** Run a promise after the result is returned (Workers: ctx.waitUntil). */
  background?: (p: Promise<unknown>) => void;
  host: string;
  ehloName: string;
  user: string;
  pass: string;
  /** Time allowed from connect until the DATA command is accepted. */
  setupTimeoutMs: number;
  /** Time allowed for the reply to the end-of-data dot. */
  finalTimeoutMs: number;
  /** Time allowed to write the message body. */
  dataTimeoutMs?: number;
  /**
   * The dot is never written later than this after the send started, so a
   * stalled record can safely be read as not sent once it is older.
   */
  maxBeforeDotMs?: number;
  /** Called before each stage change; awaited. A throw aborts (before the dot). */
  onStage?: (stage: Stage) => Promise<void>;
}

export interface Reply {
  code: number;
  lines: string[];
}

import { Buffer } from "node:buffer";

const enc = new TextEncoder();
const dec = new TextDecoder();

export class SmtpProtocolError extends Error {
  code: number | null;
  constructor(message: string, code: number | null = null) {
    super(message);
    this.code = code;
  }
}

class TimeoutError extends Error {}

/** Settle with p, or throw TimeoutError at the deadline. */
async function within<T>(p: Promise<T>, deadline: number, what: string): Promise<T> {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new TimeoutError(`timed out ${what}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new TimeoutError(`timed out ${what}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Reads CRLF-terminated lines and complete (possibly multiline) replies. */
export class ReplyReader {
  private buf = new Uint8Array(0);
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private reading = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  /** Bytes received but not yet consumed. */
  get buffered(): number {
    return this.buf.length;
  }

  /** True while a read() on the socket is outstanding. */
  get pending(): boolean {
    return this.reading;
  }

  release(): void {
    this.reader.releaseLock();
  }

  private async fill(deadline: number): Promise<void> {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new TimeoutError("timed out waiting for the server");
    this.reading = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = this.reader.read().finally(() => {
      this.reading = false;
    });
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new TimeoutError("timed out waiting for the server")), ms);
    });
    try {
      const r = await Promise.race([read, timeout]);
      if (r.done) throw new SmtpProtocolError("the server closed the connection");
      const next = new Uint8Array(this.buf.length + r.value.length);
      next.set(this.buf, 0);
      next.set(r.value, this.buf.length);
      this.buf = next;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async line(deadline: number): Promise<string> {
    for (;;) {
      for (let i = 0; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          const s = dec.decode(this.buf.subarray(0, i));
          this.buf = this.buf.slice(i + 2);
          return s;
        }
      }
      if (this.buf.length > 8192) throw new SmtpProtocolError("reply line too long");
      await this.fill(deadline);
    }
  }

  async reply(deadline: number): Promise<Reply> {
    const lines: string[] = [];
    let code = -1;
    for (;;) {
      const l = await this.line(deadline);
      const m = /^(\d{3})([ -]|$)(.*)$/.exec(l);
      if (!m) throw new SmtpProtocolError(`malformed reply: ${l.slice(0, 80)}`);
      const c = Number(m[1]);
      if (code === -1) code = c;
      else if (c !== code) throw new SmtpProtocolError("inconsistent multiline reply");
      lines.push(m[3]);
      if (m[2] !== "-") return { code, lines };
      if (lines.length > 100) throw new SmtpProtocolError("reply too long");
    }
  }
}

function b64(s: string): string {
  const bytes = enc.encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function summarize(r: Reply): string {
  return `${r.code} ${r.lines.join(" ")}`.slice(0, 300);
}

function hasCrlf(s: string): boolean {
  return /[\r\n]/.test(s);
}

/**
 * Check a ready-to-send DATA payload: CRLF line endings, dot-stuffed, ends in
 * CRLF, and contains no end-of-data sequence that would cut it short.
 * Returns an error string or null.
 */
export function checkDataPayload(body: Uint8Array): string | null {
  if (body.length < 2) return "empty message";
  if (body[body.length - 2] !== 13 || body[body.length - 1] !== 10) {
    return "message must end with CRLF";
  }
  if (body[0] === 46 /* . */ && body[1] === 13) return "message starts with an end-of-data line";
  if (indexOfSeq(body, [13, 10, 46, 13, 10]) !== -1) {
    return "message contains an unescaped end-of-data line";
  }
  return null;
}

/** Byte-sequence search with Buffer's native indexOf (a JS loop would blow the CPU limit). */
export function indexOfSeq(hay: Uint8Array, needle: number[]): number {
  return Buffer.from(hay.buffer, hay.byteOffset, hay.byteLength).indexOf(Uint8Array.from(needle));
}

interface Conn {
  sock: SocketLike;
  reader: ReplyReader;
  writer: WritableStreamDefaultWriter<Uint8Array>;
}

function attach(sock: SocketLike): Conn {
  return { sock, reader: new ReplyReader(sock.readable), writer: sock.writable.getWriter() };
}

async function cmd(c: Conn, line: string, deadline: number): Promise<Reply> {
  if (hasCrlf(line)) throw new SmtpProtocolError("command contains a line break");
  await within(c.writer.write(enc.encode(line + "\r\n")), deadline, "sending a command");
  return c.reader.reply(deadline);
}

function expect(r: Reply, ok: number[], what: string): void {
  if (!ok.includes(r.code)) throw new SmtpProtocolError(`${what} refused: ${summarize(r)}`, r.code);
}

/** Connect, STARTTLS, EHLO, AUTH. Returns a connection ready for MAIL FROM. */
async function openSession(
  p: SmtpParams,
  deadline: number,
): Promise<{ c: Conn; exts: string[] }> {
  let c = attach(p.open());
  try {
    expect(await c.reader.reply(deadline), [220], "greeting");
    const ehlo1 = await cmd(c, `EHLO ${p.ehloName}`, deadline);
    expect(ehlo1, [250], "EHLO");
    if (!ehlo1.lines.some((l) => /^STARTTLS\b/i.test(l))) {
      throw new SmtpProtocolError("server does not offer STARTTLS");
    }
    expect(await cmd(c, "STARTTLS", deadline), [220], "STARTTLS");
    // Anything already buffered after the 220 was sent before TLS and could
    // be an injected reply: refuse rather than read it later as trusted.
    if (c.reader.buffered > 0 || c.reader.pending) {
      throw new SmtpProtocolError("unexpected data after STARTTLS");
    }
    c.reader.release();
    c.writer.releaseLock();
    const tls = c.sock.startTls({ expectedServerHostname: p.host });
    c = attach(tls);
    // Only the post-TLS EHLO counts.
    const ehlo2 = await cmd(c, `EHLO ${p.ehloName}`, deadline);
    expect(ehlo2, [250], "EHLO after TLS");
    const authLine = ehlo2.lines.find((l) => /^AUTH[ =]/i.test(l)) ?? "";
    const mechs = authLine.toUpperCase().split(/[ =]/).slice(1);
    if (mechs.includes("PLAIN")) {
      if (hasCrlf(p.user) || hasCrlf(p.pass)) throw new SmtpProtocolError("bad credentials format");
      const r = await cmd(c, `AUTH PLAIN ${b64(`\u0000${p.user}\u0000${p.pass}`)}`, deadline);
      expect(r, [235], "sign-in");
    } else if (mechs.includes("LOGIN")) {
      expect(await cmd(c, "AUTH LOGIN", deadline), [334], "sign-in");
      expect(await cmd(c, b64(p.user), deadline), [334], "sign-in");
      expect(await cmd(c, b64(p.pass), deadline), [235], "sign-in");
    } else {
      throw new SmtpProtocolError("server offers no supported sign-in method");
    }
    return { c, exts: ehlo2.lines.map((l) => l.toUpperCase()) };
  } catch (e) {
    await closeQuietly(c);
    throw e;
  }
}

async function closeQuietly(c: Conn): Promise<void> {
  const soon = Date.now() + 3000;
  try {
    await within(c.writer.close(), soon, "closing");
  } catch {
    /* ignore */
  }
  try {
    await within(Promise.resolve(c.sock.close()), soon, "closing");
  } catch {
    /* ignore */
  }
}

async function quit(c: Conn): Promise<void> {
  try {
    await within(c.writer.write(enc.encode("QUIT\r\n")), Date.now() + 3000, "quitting");
    await c.reader.reply(Date.now() + 3000);
  } catch {
    /* ignore */
  }
  await closeQuietly(c);
}

function describe(e: unknown): string {
  if (e instanceof TimeoutError) return e.message;
  if (e instanceof SmtpProtocolError) return e.message;
  const m = e instanceof Error ? e.message : String(e);
  return `connection error: ${m}`.slice(0, 300);
}

/** Connect and sign in only, to check the settings. */
export async function verify(p: SmtpParams): Promise<{ ok: boolean; detail: string }> {
  try {
    const { c } = await openSession(p, Date.now() + p.setupTimeoutMs);
    await quit(c);
    return { ok: true, detail: "signed in to the SMTP server" };
  } catch (e) {
    return { ok: false, detail: describe(e) };
  }
}

/**
 * Send one message. `data` must already be CRLF-normalised and dot-stuffed and
 * end with CRLF (see checkDataPayload). Recipients are all-or-nothing: if any
 * RCPT is refused the transaction is reset and nothing is sent.
 */
export async function send(
  p: SmtpParams,
  mailFrom: string,
  rcptTo: string[],
  data: Uint8Array,
  opts: { eightBit?: boolean } = {},
): Promise<SmtpResult> {
  const started = Date.now();
  const maxBeforeDot = p.maxBeforeDotMs ?? 120_000;
  let stage: Stage = "received";
  let terminatorAttempted = false;
  let c: Conn | null = null;
  const setStage = async (s: Stage) => {
    if (p.onStage) await within(p.onStage(s), Date.now() + 5000, "recording progress");
    stage = s;
  };
  try {
    const bad = checkDataPayload(data);
    if (bad) return { outcome: "not_sent", stage, smtpCode: null, detail: bad };
    const deadline = Date.now() + p.setupTimeoutMs;
    const session = await openSession(p, deadline);
    c = session.c;
    await setStage("connected");
    await setStage("authed");
    const body8 = opts.eightBit && session.exts.some((l) => /^8BITMIME\b/.test(l)) ? " BODY=8BITMIME" : "";
    expect(await cmd(c, `MAIL FROM:<${mailFrom}>${body8}`, deadline), [250], "sender");
    for (const r of rcptTo) {
      const rr = await cmd(c, `RCPT TO:<${r}>`, deadline);
      if (rr.code !== 250 && rr.code !== 251) {
        try {
          await cmd(c, "RSET", Date.now() + 3000);
        } catch {
          /* ignore */
        }
        await quit(c);
        c = null;
        return {
          outcome: "not_sent",
          stage,
          smtpCode: rr.code,
          detail: `a recipient was refused (${rr.code}), so nothing was sent`,
        };
      }
    }
    expect(await cmd(c, "DATA", deadline), [354], "DATA");
    await setStage("data_started");
    await within(c.writer.write(data), Date.now() + (p.dataTimeoutMs ?? 60_000), "sending the message");
    // Record the attempt before the dot leaves, so a crash after this point
    // is reported as unknown rather than not_sent.
    await setStage("terminator_attempted");
    if (Date.now() - started > maxBeforeDot) {
      throw new SmtpProtocolError("took too long before the end of the message; stopped without sending");
    }
    terminatorAttempted = true;
    await within(c.writer.write(enc.encode(".\r\n")), Date.now() + 10_000, "ending the message");
    const fin = await c.reader.reply(Date.now() + p.finalTimeoutMs);
    stage = "final_reply";
    const conn = c;
    c = null;
    // Report first; say goodbye in the background so a slow close can't
    // turn a delivered message into an unknown one.
    const bye = quit(conn);
    if (p.background) p.background(bye);
    if (fin.code === 250) {
      return { outcome: "sent", stage, smtpCode: 250, detail: summarize(fin) };
    }
    if (fin.code >= 400 && fin.code < 600) {
      return { outcome: "not_sent", stage, smtpCode: fin.code, detail: summarize(fin) };
    }
    return { outcome: "unknown", stage, smtpCode: fin.code, detail: summarize(fin) };
  } catch (e) {
    if (c) await closeQuietly(c);
    const code = e instanceof SmtpProtocolError ? e.code : null;
    return {
      outcome: terminatorAttempted ? "unknown" : "not_sent",
      stage,
      smtpCode: code,
      detail: describe(e),
    };
  }
}
