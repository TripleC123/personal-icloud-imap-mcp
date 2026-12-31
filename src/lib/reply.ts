// Who a reply goes to and what it quotes, shared by reply_message and save_draft.

import type { AddressObject, ParsedMail } from "mailparser";
import { omitDataImages } from "./inline-images";
import { cleanQuotedHtml, originalText } from "./quote";
import { escapeHtml } from "./smtp";

type AddressField = AddressObject | AddressObject[] | undefined;
type Entry = AddressObject["value"][number];

// Anything else could be read as more than one address further down the line.
const PLAIN_ADDRESS = /^[^\s"<>(),;:\\[\]]+@[^\s"<>(),;:\\[\]]+$/;

export interface Mailboxes {
  addresses: string[];
  /** Entries in the header that no address could be read from. */
  unreadable: string[];
}

function addressOf(entry: Entry): string | null {
  if (entry.address) return PLAIN_ADDRESS.test(entry.address) ? entry.address : null;
  // Lists and some senders write `a@x.com via List <list@x.com>` unquoted.
  const m = /^[^<>]*<(?:mailto:)?([^<>]+)>\s*$/.exec(entry.name ?? "");
  return m && PLAIN_ADDRESS.test(m[1]) ? m[1] : null;
}

export function mailboxes(field: AddressField): Mailboxes {
  const out: Mailboxes = { addresses: [], unreadable: [] };
  const visit = (entry: Entry) => {
    if (entry.group) return entry.group.forEach(visit);
    const address = addressOf(entry);
    if (address) out.addresses.push(address);
    else if (entry.name || entry.address) out.unreadable.push(entry.name || entry.address!);
  };
  for (const f of Array.isArray(field) ? field : field ? [field] : []) f.value.forEach(visit);
  return out;
}

/** The Reply-To addresses, when there are any and they are not just the sender's. */
export function differentReplyTo(parsed: ParsedMail): string[] | undefined {
  const replyTo = mailboxes(parsed.replyTo).addresses;
  const from = mailboxes(parsed.from).addresses.map((a) => a.toLowerCase());
  return replyTo.some((a) => !from.includes(a.toLowerCase())) ? replyTo : undefined;
}

// An iCloud user owns the same name at all three of Apple's mail domains.
function ownAddresses(email: string): Set<string> {
  const lower = email.trim().toLowerCase();
  const [local, domain] = lower.split("@");
  const apple = ["icloud.com", "me.com", "mac.com"];
  return new Set(apple.includes(domain) ? apple.map((d) => `${local}@${d}`) : [lower]);
}

export interface Recipients {
  to: string[];
  cc: string[];
  /** How many addresses on the original could not be read. */
  skipped: number;
  /** Nobody to answer: neither Reply-To nor From holds a readable address. */
  senderUnreadable: boolean;
}

/** As a mail app does it: Reply-To before From, and reply-all keeps everyone on To and Cc. */
export function replyRecipients(parsed: ParsedMail, ownEmail: string, replyAll: boolean): Recipients {
  const replyTo = mailboxes(parsed.replyTo);
  const sender = replyTo.addresses.length ? replyTo : mailboxes(parsed.from);
  const senderUnreadable = !sender.addresses.length;
  if (!replyAll) return { to: sender.addresses, cc: [], skipped: 0, senderUnreadable };

  const others = mailboxes(parsed.to);
  const copied = mailboxes(parsed.cc);
  const mine = ownAddresses(ownEmail);
  const seen = new Set<string>();
  const take = (list: string[]) =>
    list.filter((a) => {
      const key = a.toLowerCase();
      if (mine.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  let to = [...take(sender.addresses), ...take(others.addresses)];
  let cc = take(copied.addresses);
  if (!to.length) {
    // Your own message with others only on Cc: they become To. With nobody
    // else on it at all, the reply goes back to you.
    if (cc.length) [to, cc] = [cc, []];
    else to = sender.addresses;
  }
  return { to, cc, skipped: others.unreadable.length + copied.unreadable.length, senderUnreadable };
}

export function replySubject(subject: string | null): string {
  if (!subject) return "Re:";
  return subject.toLowerCase().startsWith("re:") ? subject : `Re: ${subject}`;
}

export interface QuotableMessage {
  from: string | null;
  date: string | null;
  text: string | null;
  html: string | null;
}

const asHtml = (text: string) => `<div style="white-space:pre-wrap">${escapeHtml(text)}</div>`;

/** The reply's bodies with the original quoted under whichever ones were given. */
export async function quoteOriginal(
  original: QuotableMessage,
  bodyText: string | undefined,
  bodyHtml: string | undefined,
): Promise<{ text: string | undefined; html: string | undefined }> {
  let text = bodyText;
  let html = bodyHtml;
  if (text) {
    const plain = await originalText(original.text, original.html);
    if (plain) {
      const quoted = omitDataImages(plain)
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
      text = `${text}\n\nOn ${original.date ?? ""}, ${original.from ?? ""} wrote:\n${quoted}`;
    }
  }
  if (html) {
    let quoted = original.html ? await cleanQuotedHtml(original.html) : null;
    if (quoted === null) {
      const plain = await originalText(original.text, original.html);
      quoted = plain ? asHtml(omitDataImages(plain)) : null;
    }
    if (quoted !== null) {
      html = `${html}<blockquote style="border-left:2px solid #ccc;padding-left:8px;margin-left:0">${quoted}</blockquote>`;
    }
  }
  return { text, html };
}
