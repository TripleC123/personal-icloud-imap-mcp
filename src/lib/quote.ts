// Text and HTML taken from someone else's mail, made safe to send on in a reply
// or forward. The sender wrote it, so nothing here may trust its shape.

import { simpleParser } from "mailparser";
import DOMPurify from "isomorphic-dompurify";

// The HTML cleaner runs on the server's only thread and slows down sharply as
// tags nest, so anything past these limits is quoted as plain text instead.
const MAX_MARKUP = 1_000_000;
const MAX_DEPTH = 500;
const MAX_TAGS = 20_000;

const VOID = new Set(
  "area base br col embed hr img input link meta source track wbr param".split(" "),
);
// Closed by the next one of their kind, so they do not pile up when left open.
const SELF_ENDING = new Set("p li tr td th tbody thead tfoot option dt dd".split(" "));
const RAW_TEXT = new Set("style script textarea title xmp".split(" "));

/** Whether the markup is small and shallow enough to hand to the HTML cleaner. One pass. */
export function cleanable(html: string): boolean {
  if (html.replace(/data:[^"'\s>)]*/gi, "").length > MAX_MARKUP) return false;
  const lower = html.toLowerCase();
  const open = new Map<string, number>();
  let depth = 0;
  let tags = 0;
  let i = lower.indexOf("<");
  while (i !== -1) {
    if (lower.startsWith("<!--", i)) {
      const end = lower.indexOf("-->", i + 4);
      if (end === -1) break;
      i = lower.indexOf("<", end + 3);
      continue;
    }
    const closing = lower[i + 1] === "/";
    let j = i + (closing ? 2 : 1);
    if (!/[a-z]/.test(lower[j] ?? "")) {
      i = lower.indexOf("<", i + 1);
      continue;
    }
    const start = j;
    while (j < lower.length && !/[\s/>]/.test(lower[j])) j++;
    const name = lower.slice(start, j);
    // To the end of the tag, stepping over quoted attribute values.
    let afterEquals = false;
    while (j < lower.length && lower[j] !== ">") {
      const c = lower[j];
      if (afterEquals && (c === '"' || c === "'")) {
        const end = lower.indexOf(c, j + 1);
        j = end === -1 ? lower.length : end + 1;
        afterEquals = false;
        continue;
      }
      if (c === "=") afterEquals = true;
      else if (!/\s/.test(c)) afterEquals = false;
      j++;
    }
    if (closing) {
      const n = open.get(name) ?? 0;
      if (n > 0) {
        open.set(name, n - 1);
        depth--;
      }
    } else {
      if (++tags > MAX_TAGS) return false;
      if (!VOID.has(name) && !SELF_ENDING.has(name)) {
        open.set(name, (open.get(name) ?? 0) + 1);
        if (++depth > MAX_DEPTH) return false;
      }
      if (RAW_TEXT.has(name)) {
        const end = lower.indexOf(`</${name}`, j);
        if (end === -1) break;
        i = end;
        continue;
      }
    }
    i = lower.indexOf("<", j);
  }
  return true;
}

/** The original's HTML without scripts, forms or styles, or null if it is too complex to clean. */
export function cleanQuotedHtml(html: string): string | null {
  if (!cleanable(html)) return null;
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      "style",
      "form",
      "input",
      "button",
      "select",
      "textarea",
      "option",
      "dialog",
      "audio",
      "video",
    ],
  });
}

const UNQUOTABLE = "[The original message could not be converted to text.]";

/** The original as plain text, also for mail that only carries HTML. */
export async function originalText(text: string | null | undefined, html: string | null | undefined): Promise<string> {
  if (text?.trim()) return text;
  if (!html) return "";
  if (!cleanable(html)) return UNQUOTABLE;
  const body = Buffer.from(html, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const parsed = await simpleParser(
    `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}`,
  );
  return parsed.text?.trim() ? parsed.text : UNQUOTABLE;
}
