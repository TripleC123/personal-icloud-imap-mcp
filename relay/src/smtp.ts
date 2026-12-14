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
  host: string;
  ehloName: string;
  user: string;
  pass: string;
  /** Time allowed from connect until the DATA command is accepted. */
  setupTimeoutMs: number;
  /** Time allowed for the reply to the end-of-data dot. */
  finalTimeoutMs: number;
  /** Called before each stage change; awaited. A throw aborts (before the dot). */
  onStage?: (stage: Stage) => Promise<void>;
}

export interface Reply {
  code: number;
  lines: string[];
}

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

/** Byte-sequence search. Uses Buffer's native indexOf when available. */
export function indexOfSeq(hay: Uint8Array, needle: number[]): number {
  const B = (globalThis as { Buffer?: { from(a: ArrayBufferLike, o: number, l: number): { indexOf(n: Uint8Array): number } } }).Buffer;
  const n = Uint8Array.from(needle);
  if (B) return B.from(hay.buffer, hay.byteOffset, hay.byteLength).indexOf(n);
  outer: for (let i = 0; i + n.length <= hay.length; i++) {
    for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer;
    return i;
  }
  return -1;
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
  await c.writer.write(enc.encode(line + "\r\n"));
  return c.reader.reply(deadline);
}

function expect(r: Reply, ok: number[], what: string): void {
  if (!ok.includes(r.code)) throw new SmtpProtocolError(`${what} refused: ${summarize(r)}`, r.code);
}

/** Connect, STARTTLS, EHLO, AUTH. Returns a connection ready for MAIL FROM. */
async function openSession(p: SmtpParams, deadline: number): Promise<Conn> {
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
    return c;
  } catch (e) {
    await closeQuietly(c);
    throw e;
  }
}

async function closeQuietly(c: Conn): Promise<void> {
  try {
    await c.writer.close();
  } catch {
    /* ignore */
  }
  try {
    await c.sock.close();
  } catch {
    /* ignore */
  }
}

async function quit(c: Conn): Promise<void> {
  try {
    await c.writer.write(enc.encode("QUIT\r\n"));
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
    const c = await openSession(p, Date.now() + p.setupTimeoutMs);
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
): Promise<SmtpResult> {
  let stage: Stage = "received";
  let terminatorAttempted = false;
  let c: Conn | null = null;
  const setStage = async (s: Stage) => {
    if (p.onStage) await p.onStage(s);
    stage = s;
  };
  try {
    const bad = checkDataPayload(data);
    if (bad) return { outcome: "not_sent", stage, smtpCode: null, detail: bad };
    const deadline = Date.now() + p.setupTimeoutMs;
    c = await openSession(p, deadline);
    await setStage("connected");
    await setStage("authed");
    expect(await cmd(c, `MAIL FROM:<${mailFrom}>`, deadline), [250], "sender");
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
          detail: `recipient ${r} refused, so nothing was sent: ${summarize(rr)}`,
        };
      }
    }
    expect(await cmd(c, "DATA", deadline), [354], "DATA");
    await setStage("data_started");
    await c.writer.write(data);
    // Record the attempt before the dot leaves, so a crash after this point
    // is reported as unknown rather than not_sent.
    await setStage("terminator_attempted");
    terminatorAttempted = true;
    await c.writer.write(enc.encode(".\r\n"));
    const fin = await c.reader.reply(Date.now() + p.finalTimeoutMs);
    stage = "final_reply";
    if (p.onStage) await p.onStage("final_reply").catch(() => {});
    const conn = c;
    c = null;
    await quit(conn);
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
