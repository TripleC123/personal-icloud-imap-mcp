import { assertKnownHost } from "@/lib/known-hosts";
import nodemailer, { type SendMailOptions } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import DOMPurify from "isomorphic-dompurify";
import { decrypt } from "@/lib/crypto";
import type { MailAccount } from "@/lib/db/schema";
import { saveToDraftsFolder, saveToNamedFolder, saveToSentFolder, type AccountLike } from "@/lib/imap";
import {
  MAX_MESSAGE_BYTES,
  newRequestId,
  relayConfig,
  sendViaRelay,
  toSmtpData,
  verifyRelay,
} from "@/lib/relay";
import { claim, fingerprint, settle } from "@/lib/send-ledger";

export type SmtpAccountLike = Pick<
  MailAccount,
  | "userId"
  | "smtpHost"
  | "smtpPort"
  | "smtpSecure"
  | "smtpUser"
  | "smtpPasswordEnc"
  | "email"
  | "fromName"
  | "signatureHtml"
> &
  AccountLike;

/**
 * Providers whose SMTP transparently writes the message to the user's Sent
 * folder — appending via IMAP on top would create duplicates. Every other
 * provider (Outlook, iCloud, Fastmail, OVH, self-hosted…) requires the
 * IMAP APPEND to make the sent message visible in the Sent folder.
 */
function smtpAutoSavesToSent(host: string): boolean {
  const h = host.toLowerCase();
  return h === "smtp.gmail.com" || h.endsWith(".gmail.com");
}

function buildFromAddress(acc: SmtpAccountLike): string | { name: string; address: string } {
  const name = acc.fromName?.trim();
  if (!name) return acc.email;
  return { name, address: acc.email };
}

function buildTransport(acc: SmtpAccountLike) {
  assertKnownHost("smtp", acc.smtpHost);
  return nodemailer.createTransport({
    host: acc.smtpHost,
    port: acc.smtpPort,
    secure: acc.smtpSecure,
    // Without implicit TLS, never sign in unless STARTTLS succeeds.
    requireTLS: !acc.smtpSecure,
    auth: {
      user: acc.smtpUser,
      pass: decrypt(acc.smtpPasswordEnc),
    },
  });
}

export async function testSmtpConnection(acc: SmtpAccountLike): Promise<void> {
  const relay = relayConfig(acc.userId);
  if (typeof relay === "string") throw new Error(relay);
  if (relay) {
    await verifyRelay(relay);
    return;
  }
  const transport = buildTransport(acc);
  try {
    await transport.verify();
  } finally {
    transport.close();
  }
}

interface OutgoingAttachmentBase {
  filename: string;
  contentType?: string;
  contentId?: string;
  isInline?: boolean;
}

/**
 * An attachment's bytes come either base64-encoded (what MCP clients send)
 * or as a raw Buffer (server-side content, e.g. a forwarded message's parts).
 */
export type OutgoingAttachment = OutgoingAttachmentBase &
  (
    | { contentBase64: string; content?: never }
    | { content: Buffer; contentBase64?: never }
  );

export interface SendMailInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  includeSignature?: boolean;
  attachments?: OutgoingAttachment[];
  /**
   * Override the automatic Sent-folder detection. true → always APPEND,
   * false → never APPEND. When omitted, we APPEND for every provider except
   * Gmail (which saves to Sent through its SMTP on its own).
   */
  saveToSent?: boolean;
  /**
   * Send even though the same message was sent (or may have been) in the
   * last 45 minutes. Only when the user confirmed a second copy.
   */
  confirmResend?: boolean;
}

export interface SendMailResult {
  /** "relay" when sent through the SMTP relay, "smtp" when direct. */
  via: "relay" | "smtp";
  /** The relay's id for this send, for check_send_status. */
  requestId?: string;
  messageId: string;
  accepted: string[];
  rejected: string[];
  savedToSent: {
    attempted: boolean;
    ok: boolean;
    folder?: string | null;
    error?: string;
    skippedReason?: string;
  };
}

function safeSignature(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ALLOWED_ATTR: ["href", "src", "alt", "title", "style", "target", "rel", "width", "height"],
  });
}

function appendSignature(
  acc: SmtpAccountLike,
  input: SendMailInput,
): { text?: string; html?: string } {
  const sig = acc.signatureHtml;
  if (!input.includeSignature || !sig) {
    return { text: input.text, html: input.html };
  }
  const safeSig = safeSignature(sig);
  let html = input.html;
  if (html) {
    html = `${html}<br/><br/>${safeSig}`;
  } else if (input.text) {
    html = `<pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(input.text)}</pre><br/><br/>${safeSig}`;
  } else {
    html = safeSig;
  }
  return { text: input.text, html };
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface BuiltMime {
  /** The message as sent: no Bcc header. */
  raw: Buffer;
  envelope: { from: string; to: string[] };
  messageId: string;
  /** Same message (same Date and Message-ID) with the Bcc header kept, for copies the user keeps. */
  rawWithBcc: () => Promise<Buffer>;
}

function buildRawMime(mailOptions: SendMailOptions): Promise<BuiltMime> {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const composer = new MailComposer(mailOptions as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const node = composer.compile() as any;
    const envelope = node.getEnvelope();
    const messageId: string = node.messageId();
    node.build((err: Error | null, buf: Buffer) => {
      if (err) return reject(err);
      const hasBcc = !!mailOptions.bcc && String(mailOptions.bcc).trim() !== "";
      const rawWithBcc = () =>
        hasBcc
          ? new Promise<Buffer>((res, rej) => {
              node.keepBcc = true;
              node.build((e: Error | null, b: Buffer) => {
                node.keepBcc = false;
                if (e) rej(e);
                else res(b);
              });
            })
          : Promise.resolve(buf);
      resolve({ raw: buf, envelope, messageId, rawWithBcc });
    });
  });
}

function buildMailOptions(
  acc: SmtpAccountLike,
  input: SendMailInput,
): SendMailOptions {
  const { text, html } = appendSignature(acc, input);
  return {
    from: buildFromAddress(acc),
    to: input.to.join(", "),
    cc: input.cc?.join(", "),
    bcc: input.bcc?.join(", "),
    subject: input.subject,
    text,
    html,
    inReplyTo: input.inReplyTo,
    references: input.references?.join(" "),
    attachments: input.attachments?.map((a) => {
      const content = a.content ?? Buffer.from(a.contentBase64, "base64");
      return {
        filename: a.filename,
        content,
        contentType: a.contentType,
        cid: a.contentId,
        contentDisposition: a.isInline ? "inline" : "attachment",
        // RFC 2046 §5.2.1: message/* parts must not be base64/QP-encoded,
        // which is nodemailer's default for attachments. The typings lack
        // "8bit", so it goes through the header instead.
        ...(a.contentType && /^message\//i.test(a.contentType)
          ? {
              contentTransferEncoding: false as const,
              headers: {
                "Content-Transfer-Encoding": content.some((b) => b > 0x7f) ? "8bit" : "7bit",
              },
            }
          : {}),
      };
    }),
  };
}

export interface SaveDraftResult {
  ok: boolean;
  folder?: string | null;
  messageId: string;
  error?: string;
}

/**
 * Compose a message and store it in the account's Drafts folder over IMAP.
 * Nothing goes out over SMTP; the user opens the draft in their mail app and
 * sends it themselves. Works on hosts that block outbound SMTP.
 */
export async function saveDraft(
  acc: SmtpAccountLike,
  input: SendMailInput,
): Promise<SaveDraftResult> {
  const built = await buildRawMime(buildMailOptions(acc, input));
  const { messageId } = built;
  const r = await saveToDraftsFolder(acc, await built.rawWithBcc());
  return { ok: r.ok, folder: r.folder, messageId, error: r.error };
}

/** Folder that gets a copy when the result of a relay send is unclear. */
export const UNKNOWN_FOLDER = "Send Status Unknown";

/**
 * A send that did not go out, or whose result is unclear. The message is
 * written for the person reading the tool result: the first sentence says
 * what happened.
 */
export class SendFailedError extends Error {
  constructor(
    message: string,
    public outcome: "not_sent" | "unknown",
    public requestId?: string,
  ) {
    super(message);
  }
}

function dedupe(addrs: string[]): string[] {
  const seen = new Set<string>();
  return addrs.filter((a) => {
    const k = a.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function sentCopyPolicy(acc: SmtpAccountLike, input: SendMailInput): boolean {
  return input.saveToSent === true
    ? true
    : input.saveToSent === false
      ? false
      : !smtpAutoSavesToSent(acc.smtpHost);
}

async function saveSentCopy(
  acc: SmtpAccountLike,
  input: SendMailInput,
  built: BuiltMime,
): Promise<SendMailResult["savedToSent"]> {
  if (sentCopyPolicy(acc, input)) {
    let raw = built.raw;
    try {
      raw = await built.rawWithBcc();
    } catch {
      /* keep the copy without Bcc */
    }
    const r = await saveToSentFolder(acc, raw);
    return { attempted: true, ok: r.ok, folder: r.folder, error: r.error };
  }
  if (smtpAutoSavesToSent(acc.smtpHost)) {
    return { attempted: false, ok: true, skippedReason: "provider auto-saves to Sent via SMTP (Gmail)" };
  }
  return { attempted: false, ok: false, skippedReason: "saveToSent=false" };
}

/** Keep a copy the user can find, without ever throwing. */
async function keepCopy(
  built: BuiltMime,
  save: (raw: Buffer) => Promise<{ ok: boolean; folder?: string | null; error?: string }>,
): Promise<string> {
  try {
    const r = await save(await built.rawWithBcc());
    return r.ok ? `a copy was saved to the ${r.folder} folder` : `saving a copy failed (${r.error})`;
  } catch (e) {
    return `saving a copy failed (${e instanceof Error ? e.message : String(e)})`;
  }
}

async function sendThroughRelay(
  acc: SmtpAccountLike,
  input: SendMailInput,
  built: BuiltMime,
  relay: { url: string; secret: string },
): Promise<SendMailResult> {
  const data = toSmtpData(built.raw);
  const rcptTo = dedupe(built.envelope.to);
  const requestId = newRequestId();
  const toDrafts = () => keepCopy(built, (raw) => saveToDraftsFolder(acc, raw));

  if (data.length > MAX_MESSAGE_BYTES) {
    const copy = await toDrafts();
    throw new SendFailedError(
      `Not sent: the message is larger than iCloud's 20 MB limit. Nothing went out; ${copy}.`,
      "not_sent",
    );
  }

  const r = await sendViaRelay(relay, { mailFrom: built.envelope.from, rcptTo, data, requestId });

  if (r.outcome === "sent") {
    // Nothing after this point may throw: the message is out.
    let savedToSent: SendMailResult["savedToSent"];
    try {
      savedToSent = await saveSentCopy(acc, input, built);
    } catch (e) {
      savedToSent = { attempted: true, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return {
      via: "relay",
      requestId,
      messageId: built.messageId,
      accepted: rcptTo,
      rejected: [],
      savedToSent,
    };
  }

  if (r.outcome === "not_sent") {
    const copy = await toDrafts();
    throw new SendFailedError(
      `Not sent: ${r.detail}. Nothing went out; ${copy}, so it can be sent from Mail later.`,
      "not_sent",
      requestId,
    );
  }

  const copy = await keepCopy(built, (raw) =>
    saveToNamedFolder(acc, UNKNOWN_FOLDER, raw, ["\\Seen", "\\Flagged"]),
  );
  throw new SendFailedError(
    `Send status unknown: the message may or may not have gone out (${r.detail}). Do not send it again until the user checks their Sent folder or with a recipient; check_send_status with request_id ${requestId} may settle it later. For reference, ${copy}.`,
    "unknown",
    requestId,
  );
}

async function sendDirect(
  acc: SmtpAccountLike,
  input: SendMailInput,
  built: BuiltMime,
): Promise<SendMailResult> {
  const transport = buildTransport(acc);
  try {
    const info = await transport.sendMail({
      envelope: built.envelope,
      raw: built.raw,
      messageId: built.messageId,
    });
    const savedToSent = await saveSentCopy(acc, input, built);
    return {
      via: "smtp",
      messageId: info.messageId ?? built.messageId,
      accepted: (info.accepted as string[]) ?? [],
      rejected: (info.rejected as string[]) ?? [],
      savedToSent,
    };
  } finally {
    transport.close();
  }
}

export async function sendMail(
  acc: SmtpAccountLike,
  input: SendMailInput,
): Promise<SendMailResult> {
  const relay = relayConfig(acc.userId);
  const mailOptions = buildMailOptions(acc, input);

  // Compose the raw MIME once so SMTP and the IMAP copy carry the exact
  // same bytes (same Message-ID, same Date, same multipart boundaries).
  const built = await buildRawMime(mailOptions);

  if (typeof relay === "string") {
    const copy = await keepCopy(built, (raw) => saveToDraftsFolder(acc, raw));
    throw new SendFailedError(
      `Not sent: ${relay}. Nothing went out; ${copy}.`,
      "not_sent",
    );
  }

  if (!relay) return sendDirect(acc, input, built);

  // Duplicate guard, relay sends only (direct SMTP behaves as before).
  const fp = fingerprint({
    account: `${acc.email}|${acc.smtpHost}`,
    recipients: built.envelope.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
    inReplyTo: input.inReplyTo,
    attachments: (input.attachments ?? []).map(
      (a) => a.content ?? Buffer.from(a.contentBase64, "base64"),
    ),
  });
  claim(fp, input.confirmResend === true);
  let outcome: "sent" | "not_sent" | "unknown" = "not_sent";
  try {
    const result = await sendThroughRelay(acc, input, built, relay);
    outcome = "sent";
    return result;
  } catch (e) {
    if (e instanceof SendFailedError) outcome = e.outcome;
    throw e;
  } finally {
    settle(fp, outcome);
  }
}

export function sanitizeSignatureHtml(html: string): string {
  return safeSignature(html);
}
