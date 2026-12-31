// Keeps pictures pasted into an email from reaching the model as base64 text.
// Only what the read tools return is shortened: replies and forwards are built
// from the untouched original.

import { createHash } from "node:crypto";
import { hiddenEnds } from "./html-values";
import { parseMail, type Mail } from "./parse-mail";

/** An unlisted picture this small gets a note but no place in the attachments. */
const LIST_OVER_BYTES = 20 * 1024;

export interface MessageFile {
  filename: string | null;
  contentType: string;
  size: number;
  contentId: string | null;
  isInline: boolean;
  content: Buffer;
}

export interface MessageView {
  parsed: Mail;
  html: string | null;
  text: string | null;
  /** The real attachments in their usual order, then pictures written into the body. */
  files: MessageFile[];
}

// A body is written by whoever sent the mail. No pattern below repeats a group an
// unbounded number of times (that overflows the stack on a long enough input),
// and no two repeats in one can claim the same character.
const START = /data:image\//gi;
const HEADER = /data:(image\/[a-z0-9.+-]{1,50})((?:;[^;,<>]{0,200}){0,10})(?:,|&#44;)/iy;
const BASE64_RUN = /[a-z0-9+/=]+|%[0-9a-f]{2}|&#(?:43|47|61|x2b|x2f|x3d);/iy;
// One gap inside a folded URL: spaces, line ends with any "> " quoting that
// follows them, or an entity standing for either.
const GAP = /[ \t]+|[\r\n][ \t\r\n>]*|&#(?:9|10|13|x0?[9ad]);/iy;
const NEWLINE = /[\r\n]|&#(?:10|13|x0?[ad]);/i;
const DESCRIPTOR = /\d+(?:\.\d+)?[wx](?=[\s,"'])/y;
const SVG_OPEN = /\s*(?:<|%3c|&lt;)(?:svg|\?xml|%3fxml)/iy;
/** Less base64 than this is an example or a placeholder, not a picture. */
const MIN_BASE64 = 64;

type OnImage = (contentType: string, content: Buffer, isBase64: boolean) => string;

function at(re: RegExp, s: string, pos: number): string | null {
  re.lastIndex = pos;
  return re.exec(s)?.[0] ?? null;
}

function gapAt(s: string, from: number): { end: number; newline: boolean } {
  let end = from;
  let newline = false;
  for (let g = at(GAP, s, end); g; g = at(GAP, s, end)) {
    end += g.length;
    newline ||= NEWLINE.test(g);
  }
  return { end, newline };
}

// What will close the URL, judged by what opened it.
function closerFor(s: string, start: number): string | null {
  let i = start - 1;
  while (s[i] === " ") i--;
  const entity = s.slice(Math.max(0, i - 5), i + 1).match(/&(?:quot|apos|#34|#39);$/)?.[0];
  if (entity) return entity;
  return ({ '"': '"', "'": "'", "(": ")", "[": "]", "<": ">" } as Record<string, string>)[s[i]] ?? null;
}

// Between quotes or brackets the URL may be folded, as long as nothing but base64
// comes before the closer (or a srcset width). Null when that is not so.
function enclosedEnd(s: string, from: number, closer: string): number | null {
  let pos = gapAt(s, from).end;
  let piece = 0; // characters since the last gap
  for (;;) {
    const run = at(BASE64_RUN, s, pos);
    if (run) {
      pos += run.length;
      piece += run.length;
      continue;
    }
    const gap = gapAt(s, pos);
    if (s.startsWith(closer, gap.end)) return pos;
    if (gap.end === pos) return null;
    if (at(DESCRIPTOR, s, gap.end)) return pos;
    // A plain space is crossed only between long pieces (the text copy of a
    // folded picture has those), or a sentence would pass for a picture. That
    // copy puts it in square brackets, where a short last piece is allowed.
    if (!gap.newline) {
      const next = at(BASE64_RUN, s, gap.end)?.length ?? 0;
      const last = closer === "]" && s.startsWith(closer, gap.end + next);
      if (piece < 24 || !next || (next < 24 && !last)) return null;
    }
    pos = gap.end;
    piece = 0;
  }
}

// With nothing to close it, only the unbroken run is certainly the picture.
function bareEnd(s: string, from: number): number {
  let pos = from + (at(/[ \t]*/y, s, from) ?? "").length;
  for (let run = at(BASE64_RUN, s, pos); run; run = at(BASE64_RUN, s, pos)) pos += run.length;
  return pos;
}

// Where an SVG written as text ends: at the closer of its own URL, and never
// past the next picture, so each stretch of the body is searched only once.
function svgEnd(s: string, start: number, from: number): number | null {
  const closer = closerFor(s, start);
  if (!closer || at(SVG_OPEN, s, from) === null) return null;
  START.lastIndex = from;
  const following = START.exec(s)?.index ?? s.length;
  const length = s.slice(from, following).indexOf(closer);
  if (length < 0) return null;
  const last = s.slice(from, from + length).trimEnd().slice(-4).toLowerCase();
  return last.endsWith(">") || last.endsWith("%3e") || last === "&gt;" ? from + length : null;
}

function decodeBase64(payload: string): Buffer {
  const plain = payload
    .replace(/&#(?:9|10|13|x0?[9ad]);/gi, "")
    .replace(/&#(x?)([0-9a-f]+);/gi, (_, x, n) => String.fromCharCode(parseInt(n, x ? 16 : 10)))
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(plain, "base64");
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&", "#34": '"', "#39": "'" };

// Pictures written as text, which in practice means SVG.
function decodeText(payload: string, isHtml: boolean): Buffer {
  const s = isHtml
    ? payload.replace(/&(lt|gt|quot|apos|amp|#34|#39);/g, (_, name) => ENTITIES[name])
    : payload;
  try {
    return Buffer.from(decodeURIComponent(s));
  } catch {
    return Buffer.from(s);
  }
}

function replaceDataImages(s: string, isHtml: boolean, onImage: OnImage): string {
  const out: string[] = [];
  const hiddenEnd = isHtml ? hiddenEnds(s) : null;
  let done = 0;
  START.lastIndex = 0;
  for (let m = START.exec(s); m; m = START.exec(s)) {
    const start = m.index;
    const next = start + 5;
    if (/[a-z0-9]/i.test(s[start - 1] ?? "")) continue;
    HEADER.lastIndex = start;
    const header = HEADER.exec(s);
    START.lastIndex = next;
    if (!header) continue;
    const type = header[1].toLowerCase().replace(/^image\/jpg$/, "image/jpeg");
    const from = start + header[0].length;
    const isBase64 = /;\s*base64\s*(?:;|$)/i.test(header[2]);
    let end: number;
    if (isBase64) {
      const closer = closerFor(s, start);
      end = (closer ? enclosedEnd(s, from, closer) : null) ?? bareEnd(s, from);
      if (end - from < MIN_BASE64) continue;
    } else {
      // Anything else after a comma may be writing, and is left alone.
      const found = type === "image/svg+xml" ? svgEnd(s, start, from) : null;
      START.lastIndex = next; // svgEnd moved it
      if (found === null) continue;
      // A picture written out as text could hold a sentence, so in HTML it goes
      // only where the reader never sees it.
      if (hiddenEnd && found > (hiddenEnd(start) ?? -1)) continue;
      end = found;
    }
    START.lastIndex = end;
    const payload = s.slice(from, end);
    const content = isBase64 ? decodeBase64(payload) : decodeText(payload, isHtml);
    out.push(s.slice(done, start), onImage(type, content, isBase64));
    done = end;
  }
  if (done === 0) return s;
  out.push(s.slice(done));
  return out.join("");
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

// No spaces, quotes, commas or brackets, so it sits safely wherever the data:
// URL was.
function note(contentType: string, size: number, index?: number): string {
  const where = index === undefined ? "" : `;attachment=${index}`;
  return `omitted-image:${contentType};size=${sizeLabel(size)}${where}`;
}

// Longer runs come in several matches: one huge match would overflow the stack.
const LONG_RUN = /[a-z0-9+/=_-]{40,20000}/gi;
const ENCODED_MIN = 2000;

// What a page shows as nothing but space or quoting. Anything else between two
// lines, a "<" in plain text included, may be writing.
const LAYOUT = /<\/?(?:br|div|p|span|wbr|tr|td|li|font|b|i|code|tt|pre)(?=[\s/>])[^<>]*>|&(?:nbsp|gt|#(?:9|10|13|32|62|160));/gi;

// What may stand between two lines of one encoded block: line ends, quoting and,
// in HTML, layout tags.
function isGap(between: string, isHtml: boolean): boolean {
  return between.length <= 200 && /^[\s>|\\]*$/.test(isHtml ? between.replace(LAYOUT, "") : between);
}

// Says whether a run is part of a web address, judged by what stands unbroken
// before it: a scheme, or a relative path with a query, since the last "data:".
// Runs are asked about in order, so the body is read once however many there are.
function linkFinder(s: string): (start: number) => boolean {
  const mark = /[\s"'<?#]|:\/\/|data:/gi;
  let next = mark.exec(s);
  let from = 0; // where the unbroken stretch begins
  let link = false;
  return (start) => {
    // Three more characters: the run itself may begin with the "//".
    for (; next && next.index < start + 3; next = mark.exec(s)) {
      const found = next[0];
      if (found === "://") link = true;
      else if (found === "?" || found === "#") link ||= s[from] === "/";
      else {
        link = false;
        if (found.length === 1) from = mark.lastIndex;
      }
    }
    return link;
  };
}

/**
 * The safety net under the pictures: any other long block of base64, in one run
 * or in lines of equal length. Blocks under a "-----BEGIN" line (certificates,
 * keys, PGP) stay, and so do long web addresses.
 */
function omitEncoded(s: string, isHtml: boolean): string {
  const runs = [...s.matchAll(LONG_RUN)];
  const out: string[] = [];
  const inLink = linkFinder(s);
  let done = 0;
  for (let i = 0; i < runs.length; ) {
    const first = runs[i];
    const width = first[0].length;
    let last = first;
    let length = width;
    const endOf = (m: RegExpExecArray) => m.index + m[0].length;
    for (i++; i < runs.length; i++) {
      const next = runs[i];
      const size = next[0].length;
      const sameRun = next.index === endOf(last);
      if (!sameRun && !isGap(s.slice(endOf(last), next.index), isHtml)) break;
      // Only a last line may be shorter, and only if its padding shows it is one.
      const isLast = !sameRun && size < width && next[0].endsWith("=");
      if (size !== width && !sameRun && !isLast) break;
      last = next;
      length += size;
      if (isLast) {
        i++;
        break;
      }
    }
    if (length < ENCODED_MIN) continue;
    const block = s.slice(first.index, endOf(last));
    if (!/[a-z]/.test(block) || !/[A-Z]/.test(block) || !/[0-9]/.test(block)) continue;
    const before = s.slice(Math.max(0, first.index - 400), first.index);
    if (before.lastIndexOf("-----BEGIN ") > before.lastIndexOf("-----END ")) continue;
    if (inLink(first.index)) continue;
    out.push(s.slice(done, first.index), `omitted-data;size=${sizeLabel(Math.floor((length * 3) / 4))}`);
    done = endOf(last);
  }
  return done === 0 ? s : out.join("") + s.slice(done);
}

/** For text quoted into an outgoing message, where there are no attachment numbers. */
export function omitDataImages(text: string): string {
  return replaceDataImages(text, false, (type, content) => note(type, content.length));
}

const digest = (type: string, content: Buffer) =>
  `${type.toLowerCase().replace(/^image\/jpg$/, "image/jpeg")} ${createHash("sha256").update(content).digest("hex")}`;

export async function viewMessage(source: Buffer, hurry = false): Promise<MessageView> {
  // keepCidLinks: otherwise mailparser writes every embedded picture into the HTML.
  const parsed = await parseMail(source, { keepCidLinks: true, hurry });
  const files: MessageFile[] = (parsed.attachments ?? []).map((a) => ({
    filename: a.filename ?? null,
    contentType: a.contentType ?? "application/octet-stream",
    size: a.size ?? 0,
    contentId: a.contentId ?? null,
    isInline: a.contentDisposition === "inline",
    content: Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content as Uint8Array),
  }));
  const attached = parsed.attachments ?? [];
  let known: Map<string, number> | null = null;
  let written = 0;

  const onImage = (mayList: boolean): OnImage => (type, content) => {
    known ??= new Map(files.map((f, i) => [digest(f.contentType, f.content), i]));
    const key = digest(type, content);
    let index = known.get(key);
    if (index === undefined && mayList && content.length > LIST_OVER_BYTES) {
      const sub = type.slice("image/".length);
      const ext = sub === "jpeg" ? "jpg" : sub.split("+")[0];
      index = files.length;
      files.push({
        filename: `inline-image-${++written}.${ext}`,
        contentType: type,
        size: content.length,
        contentId: null,
        isInline: true,
        content,
      });
      known.set(key, index);
    }
    return note(type, content.length, index);
  };

  let html: string | null = null;
  if (typeof parsed.html === "string") {
    // The cid: links mailparser would have replaced, under its own rule.
    const linked = parsed.html.replace(/\bcid:([^'"\s]{1,256})/g, (link, cid) => {
      const i = attached.findIndex((a) => a.cid === cid && /^image\/\w+$/i.test(a.contentType));
      return i < 0 ? link : note(files[i].contentType, files[i].size, i);
    });
    html = omitEncoded(replaceDataImages(linked, true, onImage(true)), true);
  }
  // The text copy of an HTML body may have re-wrapped a text picture, which
  // would list it twice, so there only base64 pictures can add to the list.
  const hasHtml = html !== null;
  const text =
    parsed.text === undefined || parsed.text === null
      ? null
      : omitEncoded(
          replaceDataImages(parsed.text, false, (type, content, isBase64) =>
            onImage(isBase64 || !hasHtml)(type, content, isBase64),
          ),
          false,
        );
  return { parsed, html, text, files };
}
