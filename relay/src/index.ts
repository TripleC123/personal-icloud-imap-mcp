import { connect } from "cloudflare:sockets";
import { SendLog, type Caps, type SendRecord } from "./log";
import { checkFrom, isAddress, parseRcpts } from "./envelope";
import { checkDataPayload, send, verify, type SmtpParams, type SocketLike } from "./smtp";

export { SendLog };

interface Env {
  SEND_LOG: DurableObjectNamespace<SendLog>;
  RELAY_SECRET?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_FROM?: string;
  SMTP_HOST: string;
  SMTP_PORT: string;
  DAILY_MAX_MESSAGES: string;
  DAILY_MAX_RECIPIENTS: string;
  DAILY_MAX_VERIFIES: string;
}

/** iCloud's own limit is 20 MB per message. A little room for dot-stuffing. */
const MAX_BYTES = 21 * 1024 * 1024;
const MAX_RCPTS = 100;
const SETUP_TIMEOUT_MS = 25_000;
const FINAL_TIMEOUT_MS = 45_000;
/** The relay never writes the end of a message later than this after starting. */
const MAX_BEFORE_DOT_MS = 120_000;
/**
 * A record with no outcome that has not moved for this long is settled.
 * Kept well above MAX_BEFORE_DOT_MS so a still-running send can't be
 * misread as not sent.
 */
const STALE_MS = 4 * 60 * 1000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function digest(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}

async function authorized(req: Request, env: Env): Promise<boolean> {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer (.+)$/.exec(h);
  if (!m || !env.RELAY_SECRET) return false;
  const [a, b] = await Promise.all([digest(m[1]), digest(env.RELAY_SECRET)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function caps(env: Env): Caps {
  return {
    messages: Number(env.DAILY_MAX_MESSAGES) || 50,
    recipients: Number(env.DAILY_MAX_RECIPIENTS) || 200,
    verifies: Number(env.DAILY_MAX_VERIFIES) || 50,
  };
}

function missingSecret(env: Env): string | null {
  for (const k of ["RELAY_SECRET", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"] as const) {
    if (!env[k]) return k;
  }
  return null;
}

function smtpParams(env: Env, ehloName: string): SmtpParams {
  const host = env.SMTP_HOST;
  const port = Number(env.SMTP_PORT) || 587;
  return {
    host,
    ehloName,
    user: env.SMTP_USER!,
    pass: env.SMTP_PASS!,
    setupTimeoutMs: SETUP_TIMEOUT_MS,
    finalTimeoutMs: FINAL_TIMEOUT_MS,
    dataTimeoutMs: 60_000,
    maxBeforeDotMs: MAX_BEFORE_DOT_MS,
    open: () =>
      connect({ hostname: host, port }, { secureTransport: "starttls", allowHalfOpen: false }) as unknown as SocketLike,
  };
}

/** Public view of a record, settling ones whose worker is gone. */
function view(r: SendRecord): Record<string, unknown> {
  let outcome: string = r.outcome ?? "pending";
  let detail = r.detail ?? "";
  if (!r.outcome && Date.now() - r.updatedAt > STALE_MS) {
    if (r.stage === "terminator_attempted" || r.stage === "final_reply") {
      outcome = "unknown";
      detail = "the relay stopped after the end of the message was sent; no reply was recorded";
    } else {
      outcome = "not_sent";
      detail = "the relay stopped before the end of the message was sent";
    }
  }
  return {
    requestId: r.requestId,
    outcome,
    stage: r.stage,
    smtpCode: r.smtpCode,
    detail,
    createdAt: new Date(r.createdAt).toISOString(),
  };
}

const REQ_ID = /^[A-Za-z0-9_-]{16,64}$/;

async function handleSend(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const requestId = req.headers.get("x-relay-request-id") ?? "";
  if (!REQ_ID.test(requestId)) return json({ outcome: "not_sent", detail: "bad request id" }, 400);
  const mailFrom = req.headers.get("x-relay-mail-from") ?? "";
  if (!isAddress(mailFrom) || mailFrom.toLowerCase() !== env.SMTP_FROM!.toLowerCase()) {
    return json({ requestId, outcome: "not_sent", detail: "the sender is not the one this relay may send from" }, 403);
  }
  const rcpts = parseRcpts(req.headers.get("x-relay-rcpt-to"), MAX_RCPTS);
  if (typeof rcpts === "string") return json({ requestId, outcome: "not_sent", detail: rcpts }, 400);
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BYTES) {
    return json({ requestId, outcome: "not_sent", detail: "message is larger than 20 MB" }, 413);
  }
  const data = new Uint8Array(await req.arrayBuffer());
  if (data.length > MAX_BYTES) {
    return json({ requestId, outcome: "not_sent", detail: "message is larger than 20 MB" }, 413);
  }
  const fromErr = checkFrom(data, env.SMTP_FROM!);
  if (fromErr) return json({ requestId, outcome: "not_sent", detail: fromErr }, 403);
  const payloadErr = checkDataPayload(data);
  if (payloadErr) return json({ requestId, outcome: "not_sent", detail: payloadErr }, 400);

  const log = env.SEND_LOG.get(env.SEND_LOG.idFromName("global"));
  const begun = await log.begin(requestId, rcpts.length, caps(env));
  if (!begun.ok) {
    if (begun.reason === "duplicate") return json(view(begun.record), 409);
    return json({ requestId, outcome: "not_sent", detail: begun.detail }, 429);
  }

  const params = smtpParams(env, new URL(req.url).hostname);
  params.onStage = (s) => log.stage(requestId, s);
  params.background = (p) => ctx.waitUntil(p);
  const eightBit = req.headers.get("x-relay-8bit") === "1";
  // waitUntil keeps the transaction (and its log entry) going if the caller
  // hangs up mid-send.
  const work = (async () => {
    const r = await send(params, mailFrom, rcpts, data, { eightBit });
    try {
      await log.finish(requestId, r.outcome, r.stage, r.smtpCode, r.detail);
    } catch (e) {
      console.error("send log finish failed", e instanceof Error ? e.message : String(e));
    }
    return r;
  })();
  ctx.waitUntil(work);
  const r = await work;
  console.log(`send ${requestId}: ${r.outcome} at ${r.stage} (${r.smtpCode ?? "-"})`);
  return json({ requestId, ...r }, 200);
}

async function handleVerify(req: Request, env: Env): Promise<Response> {
  const log = env.SEND_LOG.get(env.SEND_LOG.idFromName("global"));
  if (!(await log.countVerify(caps(env)))) {
    return json({ ok: false, detail: "daily limit of connection checks reached" }, 429);
  }
  const r = await verify(smtpParams(env, new URL(req.url).hostname));
  return json(r, r.ok ? 200 : 502);
}

async function handleStatus(id: string, env: Env): Promise<Response> {
  if (!REQ_ID.test(id)) return json({ outcome: "not_found" }, 400);
  const log = env.SEND_LOG.get(env.SEND_LOG.idFromName("global"));
  return json(view(await log.seal(id)));
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!(await authorized(req, env))) return json({ error: "unauthorized" }, 401);
    const missing = missingSecret(env);
    if (missing) {
      return json({ outcome: "not_sent", ok: false, detail: `relay is missing the ${missing} secret` }, 500);
    }
    if (req.method === "POST" && url.pathname === "/send") return handleSend(req, env, ctx);
    if (req.method === "POST" && url.pathname === "/verify") return handleVerify(req, env);
    const m = /^\/status\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && m) return handleStatus(m[1], env);
    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
