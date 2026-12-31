import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");

// Made-up events behind a stubbed CalDAV account that applies the time filter
// the way iCloud was seen to: a repeating event is left out when the window
// holds only the new time, or only the old slot, of a moved occurrence.
const HOST = "https://caldav.icloud.com";
const CAL = "/123/calendars/work/";
const DAY = 86_400_000;

let files = []; // { name, ics, plain: [[start, end]], moved: [{ slot, to }] }, all [start, end] in ms
let bothMatch = true; // false: a stricter server, where only ordinary occurrences count
let queries = [];
let downloads = [];
let warnings = [];
console.warn = (...a) => warnings.push(a.join(" "));
beforeEach(() => {
  files = [];
  bothMatch = true;
  queries = [];
  downloads = [];
  warnings = [];
});

const matches = (f, from, to) => {
  const hit = ([start, end]) => start < to && end > from;
  return f.plain.some(hit) || (bothMatch && f.moved.some((m) => hit(m.slot) && hit(m.to)));
};
const stamp = (s) => Date.parse(s.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));

const item = (href, props) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const xml = (body) =>
  new Response(
    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`,
    { status: 207, headers: { "content-type": "application/xml" } },
  );

globalThis.fetch = async (input, init = {}) => {
  const path = new URL(String(input)).pathname;
  const body = String(init.body ?? "");
  if (path.startsWith("/.well-known")) return new Response("", { status: 404 });
  if (init.method === "REPORT" && body.includes("calendar-multiget")) {
    const asked = [...body.matchAll(/<d:href>([^<]+)<\/d:href>/g)].map((m) => decodeURIComponent(m[1]));
    const found = files.filter((f) => asked.includes(CAL + f.name));
    downloads.push(...found.map((f) => f.name));
    // Spelled differently from the query's answer, as servers may do.
    return xml(found.map((f) => item(CAL + encodeURIComponent(f.name), `<d:getetag>"1"</d:getetag><c:calendar-data><![CDATA[${f.ics}]]></c:calendar-data>`)).join(""));
  }
  if (init.method === "REPORT") {
    const [, from, to] = body.match(/time-range start="([^"]+)" end="([^"]+)"/);
    queries.push([from, to]);
    return xml(files.filter((f) => matches(f, stamp(from), stamp(to))).map((f) => item(CAL + f.name, '<d:getetag>"1"</d:getetag>')).join(""));
  }
  if (body.includes("current-user-principal")) {
    return xml(item("/", "<d:current-user-principal><d:href>/123/</d:href></d:current-user-principal>"));
  }
  if (body.includes("calendar-home-set")) {
    return xml(item("/123/", "<c:calendar-home-set><d:href>/123/calendars/</d:href></c:calendar-home-set>"));
  }
  if (body.includes("supported-report-set")) return xml(item(path, "<d:supported-report-set/>"));
  return xml(item(CAL, '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>'));
};

const { listEvents, findFreeSlots } = await import("@/lib/caldav");
const { encrypt } = await import("@/lib/crypto");
const acc = { caldavUrl: HOST, username: "u@example.com", passwordEnc: encrypt("app-password") };

const utc = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, "");
const half = (iso) => [Date.parse(iso), Date.parse(iso) + 30 * 60_000];
const file = (name, ...vevents) => ({
  name,
  ics: ["BEGIN:VCALENDAR", "VERSION:2.0", ...vevents.flatMap((v) => ["BEGIN:VEVENT", `UID:${name}`, ...v, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n"),
  plain: [],
  moved: [],
});
const at = ([start, end]) => [`DTSTART:${utc(start)}`, `DTEND:${utc(end)}`];

// A series given by its slots, with some of them moved: { [slot]: new start }.
function series(name, rrule, slots, moves = {}) {
  const changes = Object.entries(moves).map(([slot, to]) => ({ slot: half(slot), to: half(to) }));
  const f = file(
    name,
    [`SUMMARY:${name}`, ...at(half(slots[0])), `RRULE:${rrule}`],
    ...changes.map((m) => ["SUMMARY:Moved", `RECURRENCE-ID:${utc(m.slot[0])}`, ...at(m.to)]),
  );
  f.plain = slots.filter((s) => !(s in moves)).map(half);
  f.moved = changes;
  return f;
}
const oneOff = (name, start) => ({ ...file(name, [`SUMMARY:${name}`, ...at(half(start))]), plain: [half(start)] });

const SLOT = "2027-01-01T05:00:00Z"; // Thursday 23:00 in Chicago
const NEW = "2026-12-30T05:00:00Z";
const thursdays = Array.from({ length: 20 }, (_, i) => new Date(Date.parse("2026-11-06T05:00:00Z") + i * 7 * DAY).toISOString().replace(".000", ""));
const weekly = () => series("weekly@example.com.ics", "FREQ=WEEKLY", thursdays, { [SLOT]: NEW });

const window = (from, to) => ({ calendarUrl: HOST + CAL, timeMin: new Date(from), timeMax: new Date(to) });
const list = (from, to) => listEvents(acc, { ...window(from, to), expandRecurring: true });
const names = (events) => events.map((e) => e.uid);
const free = (from, to) => findFreeSlots(acc, { calendarUrls: [HOST + CAL], timeMin: new Date(from), timeMax: new Date(to), durationMinutes: 5 });
const NEW_ONLY = ["2026-12-30T00:00:00Z", "2026-12-30T12:00:00Z"];
const ROUND_NEW = [
  { start: "2026-12-30T00:00:00.000Z", end: "2026-12-30T05:00:00.000Z" },
  { start: "2026-12-30T05:30:00.000Z", end: "2026-12-30T12:00:00.000Z" },
];

test("the stub answers the five windows as iCloud did", () => {
  const f = weekly();
  const answer = (from, to) => matches(f, Date.parse(from), Date.parse(to));
  assert.equal(answer(...NEW_ONLY), false);
  assert.equal(answer("2027-01-01T00:00:00Z", "2027-01-01T06:00:00Z"), false);
  assert.equal(answer("2026-12-30T00:00:00Z", "2027-01-02T00:00:00Z"), true);
  assert.equal(answer("2026-12-24T12:00:00Z", "2026-12-30T12:00:00Z"), true);
  assert.equal(answer("2027-01-08T00:00:00Z", "2027-01-08T06:00:00Z"), true);
});

test("list_events: an occurrence moved into a window without its old slot is listed", async () => {
  files = [weekly()];
  const { events, occurrences } = await list(...NEW_ONLY);
  assert.deepEqual(names(events), ["weekly@example.com.ics"]);
  assert.equal(events[0].rrule, "FREQ=WEEKLY");
  assert.deepEqual(occurrences.map((o) => [o.summary, o.start, o.end, o.recurrenceId]), [
    ["Moved", "2026-12-30T05:00:00.000Z", "2026-12-30T05:30:00.000Z", "2027-01-01T05:00:00.000Z"],
  ]);
});

test("list_events without expansion lists the event too, and no occurrences", async () => {
  files = [weekly()];
  const result = await listEvents(acc, window(...NEW_ONLY));
  assert.deepEqual(Object.keys(result), ["events"]);
  assert.deepEqual(names(result.events), ["weekly@example.com.ics"]);
});

test("find_free_slots: the new time is busy and the old slot is free", async () => {
  files = [weekly()];
  assert.deepEqual(await free(...NEW_ONLY), ROUND_NEW);
  assert.deepEqual(await free("2027-01-01T00:00:00Z", "2027-01-01T06:00:00Z"), [
    { start: "2027-01-01T00:00:00.000Z", end: "2027-01-01T06:00:00.000Z" },
  ]);
});

test("a server that matches ordinary occurrences only gives the same answer", async () => {
  bothMatch = false;
  files = [weekly()];
  assert.deepEqual(await free(...NEW_ONLY), ROUND_NEW);
});

test("an event that the server lists itself is listed and downloaded once", async () => {
  files = [weekly()];
  for (const [from, to, starts] of [
    ["2026-12-30T00:00:00Z", "2027-01-02T00:00:00Z", ["2026-12-30T05:00:00.000Z"]],
    ["2026-12-24T12:00:00Z", "2026-12-30T12:00:00Z", ["2026-12-25T05:00:00.000Z", "2026-12-30T05:00:00.000Z"]],
    ["2027-01-08T00:00:00Z", "2027-01-08T06:00:00Z", ["2027-01-08T05:00:00.000Z"]],
  ]) {
    downloads = [];
    const { events, occurrences } = await list(from, to);
    assert.equal(events.length, 1);
    assert.deepEqual(occurrences.map((o) => o.start).sort(), starts);
    assert.equal(downloads.length, 1);
  }
});

test("nearby events with nothing in the window are not listed", async () => {
  files = [
    weekly(),
    series("other.ics", "FREQ=WEEKLY", ["2026-12-25T15:00:00Z", "2027-01-01T15:00:00Z"]),
    oneOff("before.ics", "2026-12-29T05:00:00Z"),
    oneOff("inside.ics", "2027-01-01T03:00:00Z"),
    oneOff("far.ics", "2027-03-01T05:00:00Z"),
  ];
  const { events, occurrences } = await list("2027-01-01T00:00:00Z", "2027-01-01T06:00:00Z");
  assert.deepEqual(names(events), ["inside.ics"]);
  assert.deepEqual(names(occurrences), ["inside.ics"]);
  assert.ok(!downloads.includes("far.ics"));
  assert.equal(downloads.length, new Set(downloads).size);
});

test("a monthly occurrence moved half a month, away from every slot, is found", async () => {
  bothMatch = false;
  files = [series("monthly.ics", "FREQ=MONTHLY", ["2026-11-10T15:00:00Z", "2026-12-10T15:00:00Z", "2027-01-10T15:00:00Z"], {
    "2027-01-10T15:00:00Z": "2026-12-26T03:00:00Z",
  })];
  const { occurrences } = await list("2026-12-26T00:00:00Z", "2026-12-26T12:00:00Z");
  assert.deepEqual(occurrences.map((o) => o.start), ["2026-12-26T03:00:00.000Z"]);
});

test("known limit: a yearly occurrence moved by months is still missed", async () => {
  files = [series("yearly.ics", "FREQ=YEARLY", ["2026-06-01T15:00:00Z", "2027-06-01T15:00:00Z"], {
    "2027-06-01T15:00:00Z": "2027-03-01T15:00:00Z",
  })];
  assert.deepEqual((await list("2027-03-01T00:00:00Z", "2027-03-02T00:00:00Z")).events, []);
});

test("a broken event near the window does not fail the query", async () => {
  const broken = series("broken.ics", "FREQ=WEEKLY", thursdays, { "2026-12-25T05:00:00Z": "2026-12-25T06:00:00Z" });
  broken.ics = broken.ics.replace("DTSTART:20261225T060000Z\r\n", "");
  files = [broken, weekly()];
  const { events } = await list(...NEW_ONLY);
  assert.deepEqual(names(events), ["weekly@example.com.ics"]);
  assert.equal(warnings.length, 1);
});

test("the second look is bounded, and stays between 1970 and 9999", async () => {
  await list(...NEW_ONLY);
  assert.equal(queries.length, 2);
  assert.deepEqual(queries[0], ["20261230T000000Z", "20261230T120000Z"]);
  const [from, to] = queries[1].map(stamp);
  assert.ok(to - from <= 37 * DAY);
  queries = [];
  await list("1970-01-01T00:00:00Z", "9999-12-31T23:59:59Z");
  assert.deepEqual(queries[1], ["19700101T000000Z", "99991231T235959Z"]);
});

test("an unmoved occurrence the server left out is not added", async () => {
  // As with an all-day date the server reads in another timezone: the series has
  // a move elsewhere, and the server does not count the ordinary slot here.
  const f = weekly();
  const slot = half("2026-12-18T05:00:00Z");
  f.plain = f.plain.filter(([start]) => start !== slot[0]);
  files = [f];
  const window = ["2026-12-18T00:00:00Z", "2026-12-18T12:00:00Z"];
  assert.deepEqual((await list(...window)).events, []);
  assert.deepEqual(await free(...window), [{ start: "2026-12-18T00:00:00.000Z", end: "2026-12-18T12:00:00.000Z" }]);
});
