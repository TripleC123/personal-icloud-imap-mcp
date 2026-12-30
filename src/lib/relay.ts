import { randomBytes } from "node:crypto";

/**
 * Client for the optional SMTP relay (a Cloudflare Worker, see /relay).
 * Turned on only when both SMTP_RELAY_URL and SMTP_RELAY_SECRET are set; with
 * neither set the app sends over SMTP directly, as before; with only one set,
 * nothing is sent.
 *
 * The relay has one iCloud login, shared by the whole server, so only the
 * user named in RELAY_OWNER_USER_ID may send through it.
 */

export type RelayOutcome = "sent" | "not_sent" | "unknown";

export interface RelayConfig {
  url: string;
  secret: string;
}

export interface RelayResult {
  outcome: RelayOutcome;
  requestId: string;
  smtpCode: number | null;
  detail: string;
}

/** iCloud refuses messages over 20 MB. */
export const MAX_MESSAGE_BYTES = 20 * 1024 * 1024;
const SEND_TIMEOUT_MS = 80_000;
const STATUS_TIMEOUT_MS = 10_000;
// Poll for about 45 s: long enough for a slow send that is still finishing.
const STATUS_TRIES = 10;
const STATUS_GAP_MS = 5_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Read lazily so a deploy without the variables keeps the old behaviour.
 * Returns null when the relay is off. Returns why it cannot be used, as a
 * string, when it is set up wrongly or userId is not the owner; nothing may
 * be sent then, by the relay or directly.
 */
export function relayConfig(userId: string): RelayConfig | null | string {
  const url = process.env.SMTP_RELAY_URL?.trim();
  const secret = process.env.SMTP_RELAY_SECRET?.trim();
  if (!url && !secret) return null;
  const incomplete = (why: string) => `the server's relay settings are incomplete (${why})`;
  if (!url) return incomplete("SMTP_RELAY_URL is not set (SMTP_RELAY_SECRET is)");
  if (!secret) return incomplete("SMTP_RELAY_SECRET is not set (SMTP_RELAY_URL is)");
  if (!/^https:\/\//i.test(url)) return incomplete("SMTP_RELAY_URL must start with https://");
  const owner = process.env.RELAY_OWNER_USER_ID?.trim().toLowerCase();
  if (!owner) return incomplete("RELAY_OWNER_USER_ID is not set");
  // The value is not echoed: it may be something private pasted by mistake.
  if (!UUID.test(owner)) return incomplete("RELAY_OWNER_USER_ID is not a user ID from the users table");
  if (userId?.trim().toLowerCase() !== owner) {
    return "this server's mail relay only sends for the server's owner, and this sign-in is not the owner";
  }
  return { url: url.replace(/\/+$/, ""), secret };
}

/**
 * Turn a composed message into an SMTP DATA payload: every line ending CRLF,
 * lines that start with "." doubled (RFC 5321 4.5.2), ending with CRLF.
 */
export function toSmtpData(raw: Buffer): Buffer {
  const out = Buffer.allocUnsafe(raw.length * 2 + 4);
  let o = 0;
  let lineStart = true;
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i];
    if (b === 13 /* CR */) {
      out[o++] = 13;
      out[o++] = 10;
      if (raw[i + 1] === 10) i++;
      lineStart = true;
      continue;
    }
    if (b === 10 /* bare LF */) {
      out[o++] = 13;
      out[o++] = 10;
      lineStart = true;
      continue;
    }
    if (lineStart && b === 46 /* . */) out[o++] = 46;
    out[o++] = b;
    lineStart = false;
  }
  if (!lineStart) {
    out[o++] = 13;
    out[o++] = 10;
  }
  return out.subarray(0, o);
}

export function newRequestId(): string {
  return randomBytes(18).toString("base64url");
}

/** Errors that prove the request never reached the relay. */
const NEVER_REACHED = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);

function errorCode(e: unknown): string | undefined {
  let cur: unknown = e;
  for (let k = 0; k < 4 && cur && typeof cur === "object"; k++) {
    const c = (cur as { code?: unknown }).code;
    if (typeof c === "string") return c;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface WireResult {
  outcome?: string;
  smtpCode?: number | null;
  detail?: string;
  error?: string;
}

function fromWire(requestId: string, status: number, body: WireResult): RelayResult | null {
  let detail = (body.detail ?? body.error ?? `relay answered HTTP ${status}`).slice(0, 300);
  if (/may send from/.test(detail)) {
    detail += " (the account's email address in this app must be the iCloud address the relay was set up with)";
  }
  if (body.outcome === "sent" || body.outcome === "not_sent" || body.outcome === "unknown") {
    return { outcome: body.outcome, requestId, smtpCode: body.smtpCode ?? null, detail };
  }
  if (status === 401) {
    return { outcome: "not_sent", requestId, smtpCode: null, detail: "the relay refused the app's secret (check SMTP_RELAY_SECRET)" };
  }
  if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
    return { outcome: "not_sent", requestId, smtpCode: null, detail };
  }
  return null;
}

async function pollStatus(cfg: RelayConfig, requestId: string): Promise<RelayResult> {
  let last = "the relay did not say how the send ended";
  for (let i = 0; i < STATUS_TRIES; i++) {
    if (i > 0) await sleep(STATUS_GAP_MS);
    try {
      const res = await fetch(`${cfg.url}/status/${requestId}`, {
        headers: { authorization: `Bearer ${cfg.secret}` },
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => ({}))) as WireResult;
      if (res.status === 404 && body.outcome === "not_found") {
        return { outcome: "not_sent", requestId, smtpCode: null, detail: "the relay never received the message" };
      }
      if (body.outcome === "sent" || body.outcome === "not_sent" || body.outcome === "unknown") {
        return { outcome: body.outcome, requestId, smtpCode: body.smtpCode ?? null, detail: (body.detail ?? "").slice(0, 300) };
      }
      last = body.outcome === "pending" ? "the send was still in progress at the relay" : `status check answered HTTP ${res.status}`;
    } catch (e) {
      last = `status check failed: ${message(e)}`;
    }
  }
  return { outcome: "unknown", requestId, smtpCode: null, detail: last };
}

/**
 * Hand one message to the relay. Never retries the send itself: after an
 * unclear failure it asks the relay's log what happened instead.
 */
export async function sendViaRelay(
  cfg: RelayConfig,
  input: { mailFrom: string; rcptTo: string[]; data: Buffer; requestId: string },
): Promise<RelayResult> {
  const { requestId } = input;
  let res: Response;
  try {
    res = await fetch(`${cfg.url}/send`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.secret}`,
        "content-type": "application/octet-stream",
        "x-relay-request-id": requestId,
        "x-relay-mail-from": input.mailFrom,
        "x-relay-rcpt-to": input.rcptTo.join(","),
        "x-relay-8bit": input.data.some((b) => b > 0x7f) ? "1" : "0",
      },
      body: new Uint8Array(input.data),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (e) {
    const code = errorCode(e);
    if (code && NEVER_REACHED.has(code)) {
      return { outcome: "not_sent", requestId, smtpCode: null, detail: `could not reach the relay (${code})` };
    }
    return pollStatus(cfg, requestId);
  }
  let body: WireResult = {};
  try {
    body = (await res.json()) as WireResult;
  } catch {
    /* fall through to the status check */
  }
  return fromWire(requestId, res.status, body) ?? pollStatus(cfg, requestId);
}

/** Ask the relay to sign in to SMTP, for the account's Test button. */
export async function verifyRelay(cfg: RelayConfig): Promise<void> {
  const res = await fetch(`${cfg.url}/verify`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.secret}` },
    signal: AbortSignal.timeout(40_000),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; detail?: string; error?: string };
  if (!res.ok || !body.ok) {
    throw new Error(`relay check failed: ${body.detail ?? body.error ?? `HTTP ${res.status}`}`);
  }
}
