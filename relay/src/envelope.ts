/** Pure checks on the envelope and the message headers (no I/O). */

const ADDR = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export function isAddress(s: string): boolean {
  return s.length <= 254 && ADDR.test(s);
}

/** Split, validate and dedupe a comma-separated recipient list. */
export function parseRcpts(header: string | null, max: number): string[] | string {
  if (!header) return "no recipients";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of header.split(",")) {
    const a = raw.trim();
    if (!a) continue;
    if (!isAddress(a)) return "a recipient address is not valid";
    const k = a.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  if (!out.length) return "no recipients";
  if (out.length > max) return `too many recipients (limit ${max})`;
  return out;
}

const dec = new TextDecoder();

/** Header block (up to the first empty line), unfolded, as name/value pairs. */
export function readHeaders(data: Uint8Array, limit = 256 * 1024): [string, string][] | null {
  const n = Math.min(data.length, limit);
  let end = -1;
  for (let i = 0; i + 3 < n; i++) {
    if (data[i] === 13 && data[i + 1] === 10 && data[i + 2] === 13 && data[i + 3] === 10) {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  const text = dec.decode(data.subarray(0, end));
  const unfolded = text.replace(/\r\n[ \t]+/g, " ");
  const out: [string, string][] = [];
  for (const line of unfolded.split("\r\n")) {
    const i = line.indexOf(":");
    if (i <= 0) return null;
    out.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
  }
  return out;
}

/** Addresses in a header value, ignoring quoted names and comments. */
export function headerAddresses(value: string): string[] {
  let v = value.replace(/"(?:[^"\\]|\\.)*"/g, " ");
  // Comments can nest; strip innermost first a few times.
  for (let k = 0; k < 5; k++) v = v.replace(/\([^()]*\)/g, " ");
  return v.match(/[^\s<>,;:@"()]+@[^\s<>,;:@"()]+/g) ?? [];
}

/**
 * The message must have exactly one From header naming exactly one mailbox,
 * equal to `allowed`; a Sender header, if present, must name the same one.
 * Returns an error string or null.
 */
export function checkFrom(data: Uint8Array, allowed: string): string | null {
  const headers = readHeaders(data);
  if (!headers) return "could not read the message headers";
  const want = allowed.toLowerCase();
  const froms = headers.filter(([k]) => k === "from");
  if (froms.length !== 1) return "the message must have exactly one From header";
  const addrs = headerAddresses(froms[0][1]);
  if (addrs.length !== 1 || addrs[0].toLowerCase() !== want) {
    return "the From address is not the one this relay may send from";
  }
  for (const [k, v] of headers) {
    if (k !== "sender") continue;
    const s = headerAddresses(v);
    if (s.length !== 1 || s[0].toLowerCase() !== want) {
      return "the Sender header names a different address";
    }
  }
  return null;
}
