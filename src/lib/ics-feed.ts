import ICAL from "ical.js";
import { isValidIanaTz, localPartsToUtc, utcToLocalParts } from "@/lib/caldav-tz";

// Read-only access to subscribed calendars (iCalendar feeds such as a
// webcal:// link). CalDAV servers like iCloud do not expose subscribed
// calendars, so the feed itself is fetched each time it is asked for, with a
// one-minute cache. Feeds are configured by the server owner in the
// ICS_FEEDS environment variable, one per line:
//
//   Airport Schedule|webcal://example.com/feed.ics
//
// A feed's address often works as a password, so it is never returned by the
// tools or included in error messages.

export interface FeedConfig {
  name: string;
  url: string;
}

export interface FeedOccurrence {
  calendar: string;
  uid: string;
  summary: string | null;
  location: string | null;
  description: string | null;
  start: string; // UTC ISO, or YYYY-MM-DD for all-day
  end: string; // UTC ISO, or YYYY-MM-DD (exclusive) for all-day
  startLocal: string | null; // wall-clock in displayTz
  endLocal: string | null;
  displayTz: string;
  allDay: boolean;
  status: string | null;
}

const FETCH_TIMEOUT_MS = 20_000;
const MAX_BYTES = 10 * 1024 * 1024;
const CACHE_MS = 60_000;
const MAX_OCCURRENCES = 1000;
const MAX_ITERATIONS_PER_EVENT = 5000;

export function displayTz(): string {
  const tz = process.env.ICS_DEFAULT_TZ?.trim();
  return tz && isValidIanaTz(tz) ? tz : "America/Chicago";
}

export function parseFeedConfig(raw: string | undefined): FeedConfig[] {
  if (!raw) return [];
  const out: FeedConfig[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const bar = trimmed.indexOf("|");
    if (bar <= 0) continue;
    const name = trimmed.slice(0, bar).trim();
    const url = trimmed.slice(bar + 1).trim();
    if (!name || !/^(webcals?|https?):\/\//i.test(url)) continue;
    if (!out.some((f) => f.name.toLowerCase() === name.toLowerCase())) out.push({ name, url });
  }
  return out;
}

export function configuredFeeds(): FeedConfig[] {
  return parseFeedConfig(process.env.ICS_FEEDS);
}

function candidateUrls(url: string): string[] {
  if (/^webcals?:\/\//i.test(url)) {
    const rest = url.replace(/^webcals?:\/\//i, "");
    return [`https://${rest}`, `http://${rest}`];
  }
  return [url];
}

const cache = new Map<string, { at: number; text: string }>();

async function fetchOnce(url: string): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      redirect: "follow",
      headers: { accept: "text/calendar, */*;q=0.5", "user-agent": "imap-mcp-ics/1.0" },
    });
    if (!res.ok) throw new Error(`the feed answered HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader) return await res.text();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel();
        throw new Error("the feed is larger than 10 MB");
      }
      chunks.push(value);
    }
    return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw new Error("the feed did not answer within 20 seconds");
    // Never pass on the underlying message: it can contain the feed address.
    if (e instanceof Error && /^the feed /.test(e.message)) throw e;
    throw new Error("the feed could not be reached");
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFeedText(feed: FeedConfig): Promise<string> {
  const hit = cache.get(feed.url);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.text;
  let lastErr: Error = new Error("the feed could not be reached");
  for (const u of candidateUrls(feed.url)) {
    try {
      const text = await fetchOnce(u);
      if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("the feed did not return a calendar");
      cache.set(feed.url, { at: Date.now(), text });
      return text;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastErr;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function tzidOf(t: ICAL.Time): string | null {
  const id = (t as unknown as { timezone?: string }).timezone ?? t.zone?.tzid ?? null;
  return id && id !== "floating" ? id : null;
}

/** Convert a timed ICAL.Time to a UTC Date, whatever kind of zone it has. */
export function toUtc(t: ICAL.Time, fallbackTz: string): Date {
  const parts = { year: t.year, month: t.month, day: t.day, hour: t.hour, minute: t.minute, second: t.second };
  const id = tzidOf(t);
  if (id === "UTC" || id === "Z") return new Date(Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second));
  if (id && isValidIanaTz(id)) return localPartsToUtc(id, parts);
  // A zone defined only by a VTIMEZONE in the feed: ical.js knows its offsets.
  if (id && t.zone && t.zone.tzid !== "floating") return t.toJSDate();
  return localPartsToUtc(fallbackTz, parts);
}

function dateOnly(t: ICAL.Time): string {
  return `${t.year}-${pad2(t.month)}-${pad2(t.day)}`;
}

function localIso(d: Date, tz: string): string {
  const p = utcToLocalParts(tz, d);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

function clip(s: string | null | undefined, n: number): string | null {
  if (!s) return null;
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** Parse a feed's text and list occurrences that overlap [timeMin, timeMax). */
export function occurrencesFromIcs(
  text: string,
  calendar: string,
  timeMin: Date,
  timeMax: Date,
  tz: string = displayTz(),
): FeedOccurrence[] {
  const root = new ICAL.Component(ICAL.parse(text));
  for (const vtz of root.getAllSubcomponents("vtimezone")) {
    try {
      const zone = new ICAL.Timezone(vtz);
      if (zone.tzid && !ICAL.TimezoneService.has(zone.tzid)) ICAL.TimezoneService.register(zone);
    } catch {
      /* skip a broken VTIMEZONE */
    }
  }

  const masters = new Map<string, ICAL.Component>();
  const exceptions = new Map<string, ICAL.Component[]>();
  const loose: ICAL.Component[] = [];
  for (const ve of root.getAllSubcomponents("vevent")) {
    const uid = (ve.getFirstPropertyValue("uid") as string | null) ?? null;
    if (!uid) {
      loose.push(ve);
      continue;
    }
    if (ve.getFirstProperty("recurrence-id")) {
      const list = exceptions.get(uid) ?? [];
      list.push(ve);
      exceptions.set(uid, list);
    } else if (!masters.has(uid)) {
      masters.set(uid, ve);
    }
  }
  // An override whose master is missing still counts as a plain event.
  for (const [uid, list] of exceptions) if (!masters.has(uid)) loose.push(...list);

  const out: FeedOccurrence[] = [];
  const minDay = localIso(timeMin, tz).slice(0, 10);
  const maxDay = localIso(timeMax, tz).slice(0, 10);

  const push = (
    uid: string,
    item: ICAL.Event,
    start: ICAL.Time,
    end: ICAL.Time | null,
  ): void => {
    if (out.length >= MAX_OCCURRENCES) return;
    const status = (item.component.getFirstPropertyValue("status") as string | null) ?? null;
    if (status && status.toUpperCase() === "CANCELLED") return;
    const base = {
      calendar,
      uid,
      summary: item.summary ?? null,
      location: clip(item.location, 300),
      description: clip(item.description, 500),
      displayTz: tz,
      status,
    };
    if (start.isDate) {
      let endT = end;
      if (!endT || endT.compare(start) <= 0) {
        endT = start.clone();
        endT.day += 1;
      }
      const s = dateOnly(start);
      const e = dateOnly(endT);
      if (e <= minDay || s > maxDay) return;
      out.push({ ...base, start: s, end: e, startLocal: null, endLocal: null, allDay: true });
      return;
    }
    const s = toUtc(start, tz);
    const e = end ? toUtc(end, tz) : s;
    const overlaps = e > s ? e > timeMin && s < timeMax : s >= timeMin && s < timeMax;
    if (!overlaps) return;
    out.push({
      ...base,
      start: s.toISOString(),
      end: e.toISOString(),
      startLocal: localIso(s, tz),
      endLocal: localIso(e, tz),
      allDay: false,
    });
  };

  // Stop expanding a series a day past the window, in case of odd zones.
  const stopAfter = new Date(timeMax.getTime() + 36 * 3600_000);

  for (const [uid, master] of masters) {
    let event: ICAL.Event;
    try {
      event = new ICAL.Event(master, { exceptions: exceptions.get(uid) ?? [] });
    } catch {
      continue;
    }
    if (!event.startDate) continue;
    if (!event.isRecurring()) {
      push(uid, event, event.startDate, event.endDate ?? null);
      continue;
    }
    const it = event.iterator();
    let n = 0;
    for (let next = it.next(); next && n < MAX_ITERATIONS_PER_EVENT; next = it.next(), n++) {
      const details = event.getOccurrenceDetails(next);
      const s = details.startDate;
      const sUtc = s.isDate ? new Date(Date.UTC(s.year, s.month - 1, s.day)) : toUtc(s, tz);
      if (sUtc > stopAfter && toUtc(next, tz) > stopAfter) break;
      push(uid, details.item, details.startDate, details.endDate ?? null);
      if (out.length >= MAX_OCCURRENCES) break;
    }
  }
  for (const ve of loose) {
    try {
      const ev = new ICAL.Event(ve);
      if (ev.startDate) push(ev.uid ?? "", ev, ev.startDate, ev.endDate ?? null);
    } catch {
      /* skip */
    }
  }

  out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return out;
}

export function findFeed(name: string): FeedConfig | null {
  const want = name.trim().toLowerCase();
  return configuredFeeds().find((f) => f.name.toLowerCase() === want) ?? null;
}

export async function listFeedEvents(
  feeds: FeedConfig[],
  timeMin: Date,
  timeMax: Date,
): Promise<{ occurrences: FeedOccurrence[]; errors: Array<{ calendar: string; error: string }>; truncated: boolean }> {
  const occurrences: FeedOccurrence[] = [];
  const errors: Array<{ calendar: string; error: string }> = [];
  for (const feed of feeds) {
    try {
      const text = await fetchFeedText(feed);
      occurrences.push(...occurrencesFromIcs(text, feed.name, timeMin, timeMax));
    } catch (e) {
      const msg = e instanceof Error && /^the feed /.test(e.message) ? e.message : "the feed could not be read";
      errors.push({ calendar: feed.name, error: msg });
    }
  }
  occurrences.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const truncated = occurrences.length > MAX_OCCURRENCES;
  return { occurrences: occurrences.slice(0, MAX_OCCURRENCES), errors, truncated };
}
