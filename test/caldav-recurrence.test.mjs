import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");

// Made-up events served by a stubbed CalDAV account, read through the same two
// functions the list_events and find_free_slots tools call.
const HOST = "https://caldav.icloud.com";
const CAL = "/123/calendars/work/";
let files = [];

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
  if (init.method === "REPORT") {
    return xml(
      files
        .map((ics, i) => item(`${CAL}${i}.ics`, `<d:getetag>"1"</d:getetag><c:calendar-data><![CDATA[${ics}]]></c:calendar-data>`))
        .join(""),
    );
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

const ZONE = [
  "BEGIN:VTIMEZONE", "TZID:America/Chicago",
  "BEGIN:DAYLIGHT", "TZOFFSETFROM:-0600", "TZOFFSETTO:-0500", "DTSTART:20070311T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "END:DAYLIGHT",
  "BEGIN:STANDARD", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0600", "DTSTART:20071104T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "END:STANDARD",
  "END:VTIMEZONE",
];
const vevent = (...lines) => ["BEGIN:VEVENT", "UID:e1", ...lines, "END:VEVENT"];
const file = (...parts) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...parts.flat(), "END:VCALENDAR", ""].join("\r\n");

const CT = ";TZID=America/Chicago:";
// Thursdays 23:00-23:30 in Chicago, from 2027-01-07.
const weekly = vevent("SUMMARY:Weekly", `DTSTART${CT}20270107T230000`, `DTEND${CT}20270107T233000`, "RRULE:FREQ=WEEKLY");
const moved = (slot, start, end, ...more) =>
  vevent("SUMMARY:Moved", `RECURRENCE-ID${CT}${slot}`, `DTSTART${CT}${start}`, `DTEND${CT}${end}`, ...more);

const list = async (from, to) =>
  (await listEvents(acc, { calendarUrl: HOST + CAL, timeMin: new Date(from), timeMax: new Date(to), expandRecurring: true })).occurrences;
const brief = async (from, to) => (await list(from, to)).map((o) => [o.summary, o.start, o.end, o.recurrenceId]);
const free = (from, to) =>
  findFreeSlots(acc, { calendarUrls: [HOST + CAL], timeMin: new Date(from), timeMax: new Date(to), durationMinutes: 5 });

let warnings = [];
console.warn = (...a) => warnings.push(a.join(" "));
beforeEach(() => {
  files = [];
  warnings = [];
});

const week = ["2027-01-18T06:00:00Z", "2027-01-25T06:00:00Z"]; // slot: Thu 2027-01-21 23:00
const SLOT = "2027-01-22T05:00:00.000Z";
const toTuesday = moved("20270121T230000", "20270119T180000", "20270119T190000");

test("a moved occurrence starts and ends where it was moved to", async () => {
  files = [file(ZONE, weekly, toTuesday)];
  const [o, ...rest] = await list(...week);
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [o.summary, o.start, o.end, o.startLocal, o.endLocal, o.tz],
    ["Moved", "2027-01-20T00:00:00.000Z", "2027-01-20T01:00:00.000Z", "2027-01-19T18:00:00", "2027-01-19T19:00:00", "America/Chicago"],
  );
  assert.equal(o.recurrenceId, SLOT);
});

test("find_free_slots: a moved occurrence is busy at its new time only", async () => {
  files = [file(ZONE, weekly, toTuesday)];
  assert.deepEqual(await free(...week), [
    { start: "2027-01-18T06:00:00.000Z", end: "2027-01-20T00:00:00.000Z" },
    { start: "2027-01-20T01:00:00.000Z", end: "2027-01-25T06:00:00.000Z" },
  ]);
});

test("the master is used when an override comes first in the file", async () => {
  files = [file(ZONE, toTuesday, weekly)];
  assert.deepEqual(await brief("2027-01-11T06:00:00Z", "2027-01-25T06:00:00Z"), [
    ["Weekly", "2027-01-15T05:00:00.000Z", "2027-01-15T05:30:00.000Z", "2027-01-15T05:00:00.000Z"],
    ["Moved", "2027-01-20T00:00:00.000Z", "2027-01-20T01:00:00.000Z", SLOT],
  ]);
});

// The Thursday three weeks after the window, moved into it.
const fromLater = moved("20270211T230000", "20270120T100000", "20270120T110000");

test("an occurrence moved into the window from a later slot is listed", async () => {
  files = [file(ZONE, weekly, fromLater)];
  assert.deepEqual((await brief(...week)).sort((a, b) => (a[1] < b[1] ? -1 : 1)), [
    ["Moved", "2027-01-20T16:00:00.000Z", "2027-01-20T17:00:00.000Z", "2027-02-12T05:00:00.000Z"],
    ["Weekly", SLOT, "2027-01-22T05:30:00.000Z", SLOT],
  ]);
});

test("find_free_slots: an occurrence moved in from a later slot is busy", async () => {
  files = [file(ZONE, weekly, fromLater)];
  assert.deepEqual(await free("2027-01-20T15:00:00Z", "2027-01-20T18:00:00Z"), [
    { start: "2027-01-20T15:00:00.000Z", end: "2027-01-20T16:00:00.000Z" },
    { start: "2027-01-20T17:00:00.000Z", end: "2027-01-20T18:00:00.000Z" },
  ]);
});

test("an override for a week the series no longer has is not listed", async () => {
  const ended = weekly.map((l) => (l.startsWith("RRULE") ? `${l};UNTIL=20270201T000000Z` : l));
  files = [file(ZONE, ended, fromLater)];
  assert.deepEqual((await brief(...week)).map((o) => o[0]), ["Weekly"]);
});

test("an occurrence moved later, out of the window, is not listed or busy", async () => {
  files = [file(ZONE, weekly, moved("20270121T230000", "20270127T100000", "20270127T110000"))];
  assert.deepEqual(await list(...week), []);
  assert.deepEqual(await free(...week), [{ start: "2027-01-18T06:00:00.000Z", end: "2027-01-25T06:00:00.000Z" }]);
  assert.deepEqual(await brief("2027-01-27T06:00:00Z", "2027-01-28T06:00:00Z"), [
    ["Moved", "2027-01-27T16:00:00.000Z", "2027-01-27T17:00:00.000Z", SLOT],
  ]);
});

test("a retitled occurrence keeps its time and shows its own title", async () => {
  files = [file(ZONE, weekly, moved("20270121T230000", "20270121T230000", "20270121T233000"))];
  assert.deepEqual(await brief(...week), [["Moved", SLOT, "2027-01-22T05:30:00.000Z", SLOT]]);
});

test("an override in another timezone, matched by a UTC slot, uses its own timezone", async () => {
  files = [file(ZONE, weekly, vevent(
    "SUMMARY:Away", "RECURRENCE-ID:20270122T050000Z",
    "DTSTART;TZID=Europe/Paris:20270120T090000", "DTEND;TZID=Europe/Paris:20270120T100000",
  ))];
  const [o, ...rest] = await list(...week);
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [o.start, o.end, o.startLocal, o.endLocal, o.tz, o.recurrenceId],
    ["2027-01-20T08:00:00.000Z", "2027-01-20T09:00:00.000Z", "2027-01-20T09:00:00", "2027-01-20T10:00:00", "Europe/Paris", SLOT],
  );
});

test("local time holds across DST, also for an occurrence moved over the change", async () => {
  // Clocks go forward on Sunday 2027-03-14.
  files = [file(ZONE, weekly, moved("20270318T230000", "20270312T230000", "20270312T233000"))];
  assert.deepEqual(await brief("2027-03-10T06:00:00Z", "2027-03-27T06:00:00Z"), [
    ["Weekly", "2027-03-12T05:00:00.000Z", "2027-03-12T05:30:00.000Z", "2027-03-12T05:00:00.000Z"],
    ["Moved", "2027-03-13T05:00:00.000Z", "2027-03-13T05:30:00.000Z", "2027-03-19T04:00:00.000Z"],
    ["Weekly", "2027-03-26T04:00:00.000Z", "2027-03-26T04:30:00.000Z", "2027-03-26T04:00:00.000Z"],
  ]);
});

test("an all-day occurrence moved one day earlier still lasts a day", async () => {
  files = [file(
    vevent("SUMMARY:Payday", "DTSTART;VALUE=DATE:20270101", "DTEND;VALUE=DATE:20270102", "RRULE:FREQ=WEEKLY;INTERVAL=2"),
    vevent("SUMMARY:Payday", "RECURRENCE-ID;VALUE=DATE:20270115", "DTSTART;VALUE=DATE:20270114", "DTEND;VALUE=DATE:20270115"),
  )];
  const day = (d) => new Date(2027, 0, d).toISOString(); // all-day dates are read in the server's zone
  const found = await list(day(10), day(31));
  assert.deepEqual(found.map((o) => [o.start, o.end, o.recurrenceId, o.allDay]), [
    [day(14), day(15), day(15), true],
    [day(29), day(30), day(29), true],
  ]);
  assert.deepEqual(await free(day(14), day(16)), [{ start: day(15), end: day(16) }]);
});

const daily = vevent("SUMMARY:Daily", `DTSTART${CT}20100104T090000`, `DTEND${CT}20100104T093000`, "RRULE:FREQ=DAILY");

test("a daily series that began 17 years ago is still listed and busy", async () => {
  files = [file(ZONE, daily)];
  assert.deepEqual((await brief("2027-01-18T06:00:00Z", "2027-01-20T06:00:00Z")).map((o) => o[1]), [
    "2027-01-18T15:00:00.000Z", "2027-01-19T15:00:00.000Z",
  ]);
  assert.equal((await free("2027-01-18T06:00:00Z", "2027-01-20T06:00:00Z")).length, 3);
  assert.deepEqual(warnings, []);
});

test("a window with more than 500 repeats lists them all", async () => {
  files = [file(ZONE, daily)];
  assert.equal((await list("2025-01-01T06:00:00Z", "2027-01-01T06:00:00Z")).length, 730);
});

test("a rule that repeats every second is cut short, with a warning, and the rest is listed", async () => {
  const everySecond = (from) => vevent("SUMMARY:Hostile", `DTSTART:${from}`, `DTEND:${from}`, "RRULE:FREQ=SECONDLY");
  const from = Date.now();
  files = [file(everySecond("20200101T000000Z")), file(everySecond("20270118T060001Z")), file(ZONE, weekly)];
  const found = await list(...week);
  assert.ok(Date.now() - from < 20_000);
  assert.ok(found.length <= 2001, `${found.length} listed`);
  assert.equal(found.at(-1).summary, "Weekly");
  assert.equal(warnings.length, 2);
});

test("a far-off override does not make the server walk centuries ahead", async () => {
  const yearly = weekly.map((l) => l.replace("WEEKLY", "YEARLY"));
  files = [file(ZONE, yearly, moved("90000107T230000", "20270119T180000", "20270119T190000"))];
  const from = Date.now();
  assert.deepEqual(await list(...week), []);
  assert.ok(Date.now() - from < 5_000);
});

test("a broken override after the window does not fail the query", async () => {
  const noStart = vevent(`RECURRENCE-ID${CT}20270211T230000`, "SUMMARY:Broken");
  const textId = vevent("RECURRENCE-ID;VALUE=TEXT:foo", `DTSTART${CT}20270301T100000`, "SUMMARY:Broken");
  for (const broken of [noStart, textId]) {
    files = [file(ZONE, weekly, broken)];
    assert.deepEqual(await brief(...week), [["Weekly", SLOT, "2027-01-22T05:30:00.000Z", SLOT]]);
  }
});

test("an override with an unknown timezone is read in the series' zone", async () => {
  files = [file(ZONE, weekly, vevent(
    "SUMMARY:Odd", `RECURRENCE-ID${CT}20270121T230000`,
    "DTSTART;TZID=Nowhere Standard Time:20270121T230000", "DTEND;TZID=Nowhere Standard Time:20270121T233000",
  ))];
  assert.deepEqual(await brief(...week), [["Odd", SLOT, "2027-01-22T05:30:00.000Z", SLOT]]);
});
