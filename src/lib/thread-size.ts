// Shortens a conversation that is too long for one answer, least loss first.
// The mail's own words are never paraphrased: a part is either there exactly as
// it was, or replaced by a label that says where to read it.

import { setImmediate as breathe } from "node:timers/promises";
import type { ThreadMessage } from "./imap";
import { visibleText } from "./html-values";

/** Characters of finished JSON. claude.ai takes about 150,000. */
export const THREAD_BUDGET = 120_000;

/** Bodies longer than these are not compared, so that hostile mail cannot stall the server. */
const MAX_COMPARED = 300_000;
const MAX_SEARCHED = 1_000_000;
const MAX_REMEMBERED = 1_000_000;
/** Words compared in one answer. More would take too much memory. */
const MAX_WORDS = 1_000_000;
/** With more differences than this the HTML says something else, and stays. */
const MAX_HTML_ONLY = 40;
/** A label takes about 130 characters, so replacing less gains little. */
const MIN_REPEAT = 400;
const MIN_REMOVED = 250;
/** Where a quote was cut or changed, this many words beside the change stay readable. */
const CONTEXT_WORDS = 12;

/** What was taken out of one message. */
export interface Shortened {
  references?: number;
  html?: string;
  wordsOnlyInHtml?: string[];
  repeatsOf?: Array<{ folder: string; uid: number; characters: number }>;
  bodyLeftOut?: true;
  /** To, Cc, Reply-To, ids and the attachment list; a long subject or sender is cut. */
  headersLeftOut?: true;
  attachmentsLeftOut?: number;
}

type Message = ThreadMessage & { shortened?: Shortened };
interface Answer {
  messages: ThreadMessage[];
}

const NOTE =
  "This conversation was too long for one answer, so parts were left out. The shortened field of a message lists what is missing from it; a label inside a message's text counts only if that field lists it too. For one complete message call get_message; for everything call get_thread with full: true.";

/** Length of `m` as one entry of `messages` in the finished JSON. */
function cost(m: unknown): number {
  const s = JSON.stringify(m, null, 2);
  let lines = 1;
  for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", i + 1)) lines++;
  return s.length + 4 * lines + 2;
}

const jsonLength = (s: string) => JSON.stringify(s).length - 2;

// ── Step 2: HTML that says the same as the text ─────────────────────────────

// Currency, percent, symbols and a sign before a figure change what is said, so
// they count as words.
const WORD = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{Sc}\p{So}%\u00b1\u2260\u2264\u2265\u2248]|[-+\u2212](?=\s?[\p{Sc}\p{N}])|[\p{L}\p{M}\p{N}]+/gu;
// What a text copy writes and the HTML does not show: link addresses, picture
// markers and list numbers.
const TEXT_ONLY = /[<[(]?\b(?:https?:\/\/|mailto:)[^\s<>\])]*[>\])]?|\[(?:cid|image):[^\]\n]{0,200}\]|^[ \t>]*\d{1,3}[.)](?=[ \t])/gim;
const URL_ANY = /\b(?:https?:\/\/|mailto:)[^\s<>\])"']+/gi;
const HREF = /\bhref\s{0,9}=\s{0,9}["']?((?:https?:\/\/|mailto:)[^"'\s>]+)/gi;
/** Words shown beside an HTML-only one, so that it is clear where it belongs. */
const BESIDE = 3;
const NAMED: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"',
  ndash: "-", mdash: "-", hellip: "...", euro: "€", pound: "£", zwnj: "", shy: "",
};
const MARKS: Record<string, string> = {
  grave: "\u0300", acute: "\u0301", circ: "\u0302", tilde: "\u0303", uml: "\u0308", ring: "\u030a", cedil: "\u0327",
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:#(x?)([0-9a-f]{1,6})|([a-z]{2,8}));?/gi, (all, x, code, name) => {
    if (!code) {
      const accent = /^([a-z])(grave|acute|circ|tilde|uml|ring|cedil)$/i.exec(name);
      return accent ? accent[1] + MARKS[accent[2].toLowerCase()] : (NAMED[name] ?? all);
    }
    const n = parseInt(code, x ? 16 : 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
}

/** The words of `s` in order, or null when it is too long to compare. */
function words(s: string): string[] | null {
  if (s.length > MAX_COMPARED) return null;
  const plain = s.normalize("NFKC");
  // One character can become eighteen.
  if (plain.length > MAX_COMPARED) return null;
  return plain.toLowerCase().replace(/\p{Cf}/gu, "").match(WORD) ?? [];
}

/**
 * The words only the reader of the HTML sees, each run shown with its
 * neighbours. Null when the HTML must stay: the text has a word the HTML does
 * not (something was changed, moved or removed), there is too much to list, or
 * it cannot be told.
 */
export function htmlOnlyWords(html: string, text: string): string[] | null {
  if (html.length > MAX_COMPARED * 4 || text.length > MAX_COMPARED) return null;
  const visible = visibleText(html);
  const shown = visible.length > MAX_COMPARED ? null : words(decodeEntities(visible));
  const written = words(text.replace(TEXT_ONLY, " "));
  if (!shown || !written || (!written.length && shown.length)) return null;

  const runs: Array<[from: number, to: number]> = [];
  let j = 0;
  let missing = 0;
  for (let i = 0; i < shown.length; i++) {
    if (j < written.length && shown[i] === written[j]) {
      j++;
      continue;
    }
    if (++missing > MAX_HTML_ONLY) return null;
    const last = runs.at(-1);
    if (last && last[1] === i - 1) last[1] = i;
    else runs.push([i, i]);
  }
  if (j < written.length || (missing > 10 && missing * 2 > shown.length)) return null;
  const phrases = runs.map(([from, to]) => shown.slice(Math.max(0, from - BESIDE), to + 1 + BESIDE).join(" "));
  return phrases.join("").length > 1500 ? null : phrases;
}

/** Whether the HTML links somewhere the text does not write out. */
export function hasUnwrittenLink(html: string, text: string): boolean {
  const written = new Set(text.match(URL_ANY));
  for (const m of html.matchAll(HREF)) if (!written.has(decodeEntities(m[1]))) return true;
  return false;
}

// ── Step 3: exact repeats of an earlier message ─────────────────────────────

/** The words of a text as numbers, with where each starts and ends. */
interface Tokens {
  ids: number[];
  start: number[];
  end: number[];
}
interface Repeat {
  source: number;
  /** All of that message, not only a part. */
  whole: boolean;
  opening: string;
  characters: number;
}
type Piece = string | Repeat;

// Arithmetic below 2^53. The multipliers are random, so mail cannot be written
// to make different passages look alike; a match is compared word by word anyway.
const P1 = 67108859;
const P2 = 67108837;
const M1 = 1_000_000 + Math.floor(Math.random() * 60_000_000);
const M2 = 1_000_000 + Math.floor(Math.random() * 60_000_000);

class RepeatFinder {
  private vocabulary = new Map<string, number>();
  private seen = new Map<number, { source: number; at: number }>();
  private earlier: Tokens[] = [];
  private sources: number[] = [];

  private total = 0;

  /** Splits `text` into its own words and repeats of texts given before, then remembers it. */
  split(text: string, source: number): Piece[] {
    // Past the cap a text is still searched for repeats, but not remembered.
    const full = this.total > MAX_WORDS;
    const t = this.tokens(text, !full);
    const n = t.ids.length;
    this.total += n;
    // The shortest run of words from i on that is long enough to replace.
    const hashes = this.windows(t);
    const pieces: Piece[] = [];
    let done = 0;
    for (let i = 0; i < hashes.length; ) {
      const hit = this.seen.get(hashes[i].hash);
      let length = 0;
      const other = hit && this.earlier[hit.source];
      if (hit && other) {
        while (i + length < n && hit.at + length < other.ids.length && t.ids[i + length] === other.ids[hit.at + length]) length++;
      }
      if (!hit || !other || length < hashes[i].size) {
        i++;
        continue;
      }
      // A changed figure or a missing "not" must not vanish between two labels.
      const first = i === 0 || hit.at === 0 ? i : i + CONTEXT_WORDS;
      const last = i + length - 1 - (i + length === n || hit.at + length === other.ids.length ? 0 : CONTEXT_WORDS);
      i += length;
      if (last < first || t.end[last] - t.start[first] < MIN_REMOVED) continue;
      const from = t.start[first];
      const to = t.end[last];
      const opening = text.slice(from, Math.min(to, from + 60)).replace(/[\s>"'[\]]+/g, " ").trim();
      pieces.push(text.slice(done, from), {
        source: this.sources[hit.source],
        whole: hit.at === 0 && length === other.ids.length,
        opening,
        characters: to - from,
      });
      done = to;
    }
    pieces.push(text.slice(done));

    if (full) return pieces.filter((p) => p !== "");
    const index = this.earlier.push(t) - 1;
    this.sources.push(source);
    for (let i = 0; i < hashes.length && this.seen.size < MAX_REMEMBERED; i++) {
      if (!this.seen.has(hashes[i].hash)) this.seen.set(hashes[i].hash, { source: index, at: i });
    }
    return pieces.filter((p) => p !== "");
  }

  // Quote marks at the start of a line and the line breaks themselves do not count.
  private tokens(text: string, learn: boolean): Tokens {
    const t: Tokens = { ids: [], start: [], end: [] };
    for (const m of text.matchAll(/(?:^|\n)[ \t>]+|\S+/g)) {
      if (m[0][0] === "\n" || (m.index === 0 && /^[ \t>]+$/.test(m[0]))) continue;
      let id = this.vocabulary.get(m[0]);
      if (id === undefined && learn) this.vocabulary.set(m[0], (id = this.vocabulary.size + 1));
      t.ids.push(id ?? 0); // 0 is no remembered word
      t.start.push(m.index);
      t.end.push(m.index + m[0].length);
    }
    return t;
  }

  private windows({ ids, start, end }: Tokens): Array<{ hash: number; size: number }> {
    const out: Array<{ hash: number; size: number }> = [];
    const width = (i: number) => end[i] - start[i] + 1;
    let [h1, h2, p1, p2] = [0, 0, 1, 1]; // p: the multiplier to the power of the window's size
    const inverse1 = power(M1, P1 - 2, P1);
    const inverse2 = power(M2, P2 - 2, P2);
    let to = 0;
    let total = 0;
    for (let i = 0; i < ids.length; i++) {
      while (to < ids.length && total < MIN_REPEAT) {
        h1 = (h1 * M1 + ids[to]) % P1;
        h2 = (h2 * M2 + ids[to]) % P2;
        p1 = (p1 * M1) % P1;
        p2 = (p2 * M2) % P2;
        total += width(to++);
      }
      if (total < MIN_REPEAT) break;
      out.push({ hash: h1 * 2 ** 26 + h2, size: to - i });
      p1 = (p1 * inverse1) % P1;
      p2 = (p2 * inverse2) % P2;
      h1 = (h1 - ((ids[i] * p1) % P1) + P1) % P1;
      h2 = (h2 - ((ids[i] * p2) % P2) + P2) % P2;
      total -= width(i);
    }
    return out;
  }
}

function power(base: number, exponent: number, mod: number): number {
  let result = 1;
  for (let b = base % mod, e = exponent; e > 0; e = Math.floor(e / 2)) {
    if (e % 2) result = (result * b) % mod;
    b = (b * b) % mod;
  }
  return result;
}

// ── The steps ───────────────────────────────────────────────────────────────

const where = (m: Pick<ThreadMessage, "folder" | "uid">) => `folder ${m.folder}, UID ${m.uid}`;

function repeatLabel(r: Repeat, m: ThreadMessage, present: boolean): string {
  const what = r.whole
    ? `Repeat of message UID ${m.uid} in ${m.folder}`
    : `Repeat of part of message UID ${m.uid} in ${m.folder}, starting '${r.opening}',`;
  const find = present ? "Its full text is elsewhere in this answer." : `Read it with get_message: ${where(m)}.`;
  return `[${what} removed to save space. ${find}]`;
}

function clip(s: string | null): string | null {
  if (!s) return s;
  let out = s.slice(0, 60);
  while (jsonLength(out) > 90) out = out.slice(0, Math.floor(out.length * 0.8));
  return out.length < s.length ? `${out}…` : s;
}

/**
 * The answer as it is when it fits. Otherwise a copy that fits, with a
 * `shortened` field on the answer and on each message that lost something.
 * `answer` must already hold everything the caller will send.
 */
export async function shortenThread<A extends Answer>(
  answer: A,
  anchor: { folder: string; uid: number },
  budget = THREAD_BUDGET,
): Promise<A | (A & { shortened: string })> {
  const { messages: original, ...head } = answer;
  if (!original.length) return answer;
  const costs: number[] = [];
  for (const m of original) {
    costs.push(cost(m));
    if (costs.at(-1)! > 100_000) await breathe();
  }
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  // An empty list is written "[]", a filled one with a line end and two spaces inside.
  if (JSON.stringify({ ...head, messages: [] }, null, 2).length + 2 + sum(costs) <= budget) return answer;

  const base = JSON.stringify({ ...head, shortened: NOTE, messages: [] }, null, 2).length + 2;
  const messages: Message[] = [...original];
  const fits = () => base + sum(costs) <= budget;
  const finish = () => ({ ...head, shortened: NOTE, messages }) as unknown as A & { shortened: string };
  /** Changes one message if that makes it shorter. */
  const change = (i: number, fields: Partial<Message>, shortened: Shortened): boolean => {
    const { folder, uid, shortened: earlier, ...rest } = messages[i];
    // Near the top, so that it is read before the body.
    const changed = { folder, uid, shortened: { ...earlier, ...shortened }, ...rest, ...fields };
    const size = cost(changed);
    if (size >= costs[i]) return false;
    [messages[i], costs[i]] = [changed, size];
    return true;
  };

  // 1. The ids of earlier messages.
  messages.forEach((m, i) => {
    if (m.references.length) change(i, { references: [] }, { references: m.references.length });
  });
  if (fits()) return finish();

  // 2. HTML that says what the text says.
  for (const [i, m] of messages.entries()) {
    if (!m.html || !m.text?.trim()) continue;
    await breathe();
    const extra = htmlOnlyWords(m.html, m.text);
    if (!extra) continue;
    const words = extra.length ? { wordsOnlyInHtml: extra } : {};
    const links = hasUnwrittenLink(m.html, m.text) ? " Some link addresses are only in the HTML; get_message has them." : "";
    const said =
      (extra.length
        ? "Left out: the text has the same words, but for those in wordsOnlyInHtml, shown with their neighbours."
        : "Left out: the text has the same words.") + links;
    change(i, { html: null }, { html: said, ...words });
  }
  if (fits()) return finish();

  // 3. Repeats of earlier messages, oldest first.
  const finder = new RepeatFinder();
  const pieces: Array<Piece[] | null> = messages.map(() => null);
  const render = (list: Piece[], present: (source: number) => boolean) =>
    list.map((p) => (typeof p === "string" ? p : repeatLabel(p, messages[p.source], present(p.source)))).join("");
  for (const [i, m] of messages.entries()) {
    if (!m.text || m.text.length > MAX_SEARCHED) continue;
    await breathe();
    const list = finder.split(m.text, i);
    const taken = new Map<number, number>();
    for (const p of list) if (typeof p !== "string") taken.set(p.source, (taken.get(p.source) ?? 0) + p.characters);
    if (!taken.size) continue;
    const repeatsOf = [...taken].map(([source, characters]) => ({
      folder: messages[source].folder,
      uid: messages[source].uid,
      characters,
    }));
    // Counted with the longer of the two labels.
    const long = [true, false].map((present) => render(list, () => present)).sort((a, b) => b.length - a.length)[0];
    if (change(i, { text: long }, { repeatsOf })) pieces[i] = list;
  }

  // 4. Bodies. All go, then the anchor's and the newest come back while there is room.
  const out = new Set<number>();
  if (!fits()) {
    const full = messages.map((m, i) => ({ m, cost: costs[i] }));
    const brief = ({ folder, uid, shortened, ...m }: Message): Message => ({
      folder,
      uid,
      shortened: { ...(shortened?.references ? { references: shortened.references } : {}), bodyLeftOut: true },
      ...m,
      text: `[Body left out to save space. It is not empty. Read it with get_message: ${where({ folder, uid })}.]`,
      html: null,
    });
    const small = messages.map((m) => (m.text?.trim() || m.html?.trim() ? brief(m) : m));
    // The fields are absent, not empty: "to: []" would say that there was nobody.
    const tiny = small.map(
      (m, i) =>
        ({
          folder: m.folder,
          uid: m.uid,
          shortened: { ...m.shortened, headersLeftOut: true, attachmentsLeftOut: original[i].attachments.length || undefined },
          subject: clip(m.subject),
          from: clip(m.from),
          date: m.date,
          text: m.text,
        }) as Message,
    );
    const smallCosts = small.map(cost);
    const tinyCosts = tiny.map(cost);
    // Headers can be too long as well: pages of recipients or attachment links.
    const headersFit = base + sum(smallCosts) <= budget / 2;
    const use = (i: number, m: Message, c: number) => {
      [messages[i], costs[i]] = [m, c];
    };
    messages.forEach((_, i) => (headersFit ? use(i, small[i], smallCosts[i]) : use(i, tiny[i], tinyCosts[i])));
    let left = budget - base - sum(costs);
    const at = messages.findIndex((m) => m.folder === anchor.folder && m.uid === anchor.uid);
    const order = [...messages.keys()].reverse().sort((a, b) => Number(b === at) - Number(a === at));
    for (const options of [full, small.map((m, i) => ({ m, cost: smallCosts[i] }))]) {
      for (const i of order) {
        if (messages[i] === full[i].m || options[i].cost - costs[i] > left) continue;
        left -= options[i].cost - costs[i];
        use(i, options[i].m, options[i].cost);
      }
    }
    messages.forEach((m, i) => {
      if (m.shortened?.bodyLeftOut) out.add(i);
    });
  }

  // A label may say "in this answer" only if that text, and all it points to, is.
  // Labels point to messages handled before, so one pass in order is enough.
  const complete: boolean[] = [];
  for (const [i, m] of messages.entries()) {
    const list = out.has(i) ? null : pieces[i];
    complete[i] = !out.has(i) && (list ?? []).every((p) => typeof p === "string" || complete[p.source]);
    if (list) messages[i] = { ...m, text: render(list, (source) => complete[source]) };
  }
  return finish();
}
