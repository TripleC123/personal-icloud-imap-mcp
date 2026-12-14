import { createHash } from "node:crypto";

/**
 * Remembers recent sends in this process so a retried tool call does not
 * send the same message twice. Keyed by a fingerprint of the message, not
 * by a request id, because a client retry builds a fresh request.
 */

type State = "in_flight" | "sent" | "unknown";
interface Entry {
  state: State;
  at: number;
}

const WINDOW_MS = 45 * 60 * 1000;
const entries = new Map<string, Entry>();

function prune(now: number): void {
  for (const [k, v] of entries) {
    if (v.state !== "in_flight" && now - v.at > WINDOW_MS) entries.delete(k);
  }
}

export interface FingerprintInput {
  account: string;
  recipients: string[];
  subject: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  attachments: Buffer[];
}

export function fingerprint(f: FingerprintInput): string {
  const h = createHash("sha256");
  const parts = [
    f.account.toLowerCase(),
    [...new Set(f.recipients.map((r) => r.toLowerCase()))].sort().join(","),
    f.subject,
    f.text ?? "",
    f.html ?? "",
    f.inReplyTo ?? "",
    ...f.attachments.map((a) => createHash("sha256").update(a).digest("hex")),
  ];
  for (const p of parts) {
    h.update(String(Buffer.byteLength(p)));
    h.update(":");
    h.update(p);
  }
  return h.digest("hex");
}

export class DuplicateSendError extends Error {}

/**
 * Claim the fingerprint for a send. Throws DuplicateSendError when the same
 * message is being sent right now, or was sent (or may have been) recently
 * and the caller did not confirm a resend.
 */
export function claim(fp: string, confirmResend: boolean): void {
  const now = Date.now();
  prune(now);
  const e = entries.get(fp);
  if (e?.state === "in_flight") {
    throw new DuplicateSendError(
      "Not sent: this same message is already being sent. Wait for that send to finish before trying again.",
    );
  }
  if (e && !confirmResend) {
    const mins = Math.max(1, Math.round((now - e.at) / 60000));
    throw new DuplicateSendError(
      e.state === "sent"
        ? `Not sent: this same message was already sent ${mins} minute(s) ago. Send it again only if the user confirms they want a second copy, by passing confirm_resend: true.`
        : `Not sent: this same message may already have gone out ${mins} minute(s) ago (that send's result was unclear). Ask the user to check their Sent folder or with the recipient first; pass confirm_resend: true only if they confirm it should go again.`,
    );
  }
  entries.set(fp, { state: "in_flight", at: now });
}

export function settle(fp: string, outcome: "sent" | "not_sent" | "unknown"): void {
  if (outcome === "not_sent") entries.delete(fp);
  else entries.set(fp, { state: outcome, at: Date.now() });
}
