import "./hooks.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";

// Made-up events that keep ical.js busy for ever. A test cannot stop such a loop
// in its own process, so each case runs in a child that is killed when it hangs.
const HOST = "https://caldav.icloud.com";
const CAL = "/123/calendars/work/";
const KILL_AFTER_MS = 10_000;

const cal = (...lines) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines.flat(), "END:VCALENDAR", ""].join("\r\n");
const vevent = (uid, ...lines) => ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${uid}`, ...lines, "END:VEVENT"];
const repeating = (uid, rule) => vevent(uid, "DTSTART:20270105T100000Z", "DTEND:20270105T110000Z", `RRULE:${rule}`);
const zone = (tzid, rule) => [
  "BEGIN:VTIMEZONE", ...(tzid ? [`TZID:${tzid}`] : []),
  "BEGIN:STANDARD", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0600", "DTSTART:19700101T020000", `RRULE:${rule}`, "END:STANDARD", "END:VTIMEZONE",
];
const inZone = (uid, tzid) => vevent(uid, `DTSTART;TZID=${tzid}:20270105T100000`, `DTEND;TZID=${tzid}:20270105T110000`);

const NEVER = "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30";
const movedIn = (uid) => vevent(uid, "RECURRENCE-ID:20270112T100000Z", "DTSTART:20270107T100000Z", "DTEND:20270107T110000Z");
const good = repeating("good", "FREQ=WEEKLY");
const single = vevent("single", "DTSTART:20270106T100000Z", "DTEND:20270106T110000Z");
const GOOD_START = "2027-01-05T10:00:00.000Z";
const window = ["2027-01-04T00:00:00Z", "2027-01-11T00:00:00Z"];

if (process.env.HOSTILE_CASE) {
  const input = await new Promise((resolve) => process.once("message", resolve));
  process.send(await inChild(input).catch((e) => ({ error: e.message })), () => process.exit(0));
} else {
  defineTests();
}

// `nearby` are events that the server only returns for a wider window.
async function inChild({ files = [], nearby = [], feeds = {}, calls }) {
  process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");
  process.env.ICS_FEEDS = Object.keys(feeds).map((name) => `${name}|https://feeds.example.com/${name}.ics`).join("\n");
  const item = (href, props) =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const xml = (body) =>
    new Response(
      `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`,
      { status: 207, headers: { "content-type": "application/xml" } },
    );
  const utc = (iso) => new Date(iso).toISOString().replace(/[-:]|\.\d+/g, "");
  const puts = [];
  globalThis.fetch = async (address, init = {}) => {
    const { hostname, pathname: path } = new URL(String(address));
    if (hostname === "feeds.example.com") return new Response(feeds[path.slice(1, -4)]);
    const body = String(init.body ?? "");
    if (path.startsWith("/.well-known")) return new Response("", { status: 404 });
    if (init.method === "PUT") return puts.push(body), new Response(null, { status: 204 });
    if (init.method === "REPORT") {
      const range = body.match(/time-range start="([^"]+)"/)?.[1];
      const given = !range || range === utc(calls[0][1][0]) ? files : [...files, ...nearby];
      const asked = body.includes("calendar-multiget") ? [...files, ...nearby] : given;
      return xml(asked.map((ics, i) => !range && !body.includes(`${CAL}${i}.ics<`) ? "" : item(`${CAL}${i}.ics`, `<d:getetag>"1"</d:getetag><c:calendar-data><![CDATA[${ics}]]></c:calendar-data>`)).join(""));
    }
    if (body.includes("current-user-principal")) return xml(item("/", "<d:current-user-principal><d:href>/123/</d:href></d:current-user-principal>"));
    if (body.includes("calendar-home-set")) return xml(item("/123/", "<c:calendar-home-set><d:href>/123/calendars/</d:href></c:calendar-home-set>"));
    if (body.includes("supported-report-set")) return xml(item(path, "<d:supported-report-set/>"));
    return xml(item(CAL, '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>'));
  };
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(" "));

  const { listEvents, findFreeSlots, getEvent, updateEvent } = await import("@/lib/caldav");
  const { configuredFeeds, listFeedEvents } = await import("@/lib/ics-feed");
  const { encrypt } = await import("@/lib/crypto");
  const acc = { caldavUrl: HOST, username: "u@example.com", passwordEnc: encrypt("app-password") };
  const run = {
    list: ([from, to], expandRecurring = true) =>
      listEvents(acc, { calendarUrl: HOST + CAL, timeMin: new Date(from), timeMax: new Date(to), expandRecurring }),
    free: ([from, to]) =>
      findFreeSlots(acc, { calendarUrls: [HOST + CAL], timeMin: new Date(from), timeMax: new Date(to), durationMinutes: 5 }),
    get: () => getEvent(acc, HOST + CAL, `${HOST}${CAL}0.ics`),
    update: (patch) => updateEvent(acc, HOST + CAL, `${HOST}${CAL}0.ics`, '"1"', patch),
    feed: ([from, to]) => listFeedEvents(configuredFeeds(), new Date(from), new Date(to)),
  };

  // The longest time in which the server could not do anything else.
  let last = performance.now();
  let stall = 0;
  const beat = () => {
    stall = Math.max(stall, performance.now() - last);
    last = performance.now();
  };
  const timer = setInterval(beat, 5);
  const results = [];
  for (const [name, ...args] of calls) {
    const from = performance.now();
    const outcome = await run[name](...args).then((value) => ({ value }), (e) => ({ error: e.message }));
    results.push({ ...outcome, ms: performance.now() - from });
  }
  beat();
  clearInterval(timer);
  const { default: ICAL } = await import("ical.js");
  const cached = Object.keys(ICAL.Time._dowCache).length + Object.keys(ICAL.Time._wnCache).length;
  return { results, warnings, puts, stall, cached };
}

function read(input) {
  return new Promise((resolve, reject) => {
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const child = fork(import.meta.filename, {
      env: { ...env, HOSTILE_CASE: "1" },
      execArgv: ["--no-warnings", "--max-old-space-size=400"],
    });
    child.send(input);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the server hung for ${(input.killAfter ?? KILL_AFTER_MS) / 1000} seconds`));
    }, input.killAfter ?? KILL_AFTER_MS);
    child.once("message", (answer) => {
      clearTimeout(timer);
      if (answer.error) reject(new Error(answer.error));
      else resolve(answer);
    });
    // Not "exit", which can come before the answer.
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`the server stopped (${code ?? signal})`));
    });
  });
}

const starts = (occurrences) => occurrences.map((o) => [o.uid, o.start]);
const MAX_STALL_MS = 2_500; // one step is stopped after 500 ms; the rest is for a busy machine

function defineTests() {
  describe("events that loop for ever", { concurrency: 3 }, () => {
    for (const rule of [
      NEVER,
      "FREQ=HOURLY;BYMONTHDAY=31;BYMONTH=4",
      "FREQ=MINUTELY;BYMONTH=2;BYMONTHDAY=30",
      "FREQ=SECONDLY;BYMONTH=6", // about 7 seconds
      "FREQ=DAILY;INTERVAL=1000000000000",
    ]) {
      test(`list_events: ${rule} is left out, the others are listed`, async () => {
        const { results: [r], warnings, stall } = await read({
          files: [cal(repeating("bad", rule)), cal(good), cal(single)],
          calls: [["list", window]],
        });
        assert.deepEqual(starts(r.value.occurrences), [["good", GOOD_START], ["single", "2027-01-06T10:00:00.000Z"]]);
        // The caller still sees the event itself, with its rule.
        assert.deepEqual(r.value.events.map((e) => e.uid), ["bad", "good", "single"]);
        assert.ok(r.value.events[0].rrule);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /not read.*work\/0\.ics.*takes too long/);
        assert.ok(stall < MAX_STALL_MS, `held up for ${stall} ms`);
      });
    }

    test("one that the server only finds near the window is listed without occurrences, and logged", async () => {
      const { results: [list, free], warnings } = await read({
        files: [cal(good)],
        nearby: [cal(repeating("bad", NEVER), movedIn("bad"))],
        calls: [["list", window], ["free", window]],
      });
      assert.deepEqual(list.value.events.map((e) => e.uid), ["good", "bad"]);
      assert.deepEqual(starts(list.value.occurrences), [["good", GOOD_START]]);
      assert.equal(free.value.length, 2);
      assert.equal(warnings.length, 2);
      assert.match(warnings[0], /not read.*work\/1\.ics.*takes too long/);
    });

    test("find_free_slots: other events stay busy", async () => {
      const { results: [r] } = await read({ files: [cal(repeating("bad", NEVER)), cal(good)], calls: [["free", window]] });
      assert.deepEqual(r.value, [
        { start: "2027-01-04T00:00:00.000Z", end: GOOD_START },
        { start: "2027-01-05T11:00:00.000Z", end: "2027-01-11T00:00:00.000Z" },
      ]);
    });

    // These need no repeat rule on the event, and hang without expand_recurring too.
    const untimed = {
      "a timezone whose rule never matches": cal(zone("Office", NEVER), inZone("bad", "Office")),
      "a timezone that changes every second": cal(zone("Office", "FREQ=SECONDLY"), inZone("bad", "Office")),
      "an endless duration": cal(vevent("bad", "DTSTART:20270105T100000Z", "DURATION:P999999999999999W")),
    };
    for (const [what, ics] of Object.entries(untimed)) {
      test(`list_events and get_event: ${what} gives an event without times`, async () => {
        const { results: [list, get] } = await read({ files: [ics, cal(good)], calls: [["list", window, false], ["get"]] });
        assert.deepEqual(list.value.events.map((e) => [e.uid, e.start, e.end]), [
          ["bad", null, null],
          ["good", GOOD_START, "2027-01-05T11:00:00.000Z"],
        ]);
        assert.deepEqual([get.value.event.summary, get.value.event.start, get.value.raw.includes("UID:bad")], ["bad", null, true]);
      });
    }

    test("update_event: a time that cannot be worked out is an error, and nothing is saved", async () => {
      const { results: [r, s], puts } = await read({
        files: [untimed["a timezone whose rule never matches"]],
        calls: [["update", { tz: null }], ["update", { summary: "New" }]],
      });
      assert.match(r.error, /takes too long/);
      assert.equal(s.error, undefined);
      assert.equal(puts.length, 1);
      assert.match(puts[0], /SUMMARY:New/);
    });

    test("list_subscribed_events: such events are left out and counted, the others are listed", async () => {
      const { results: [r], stall } = await read({
        feeds: {
          shifts: cal(repeating("bad", NEVER), good, vevent("long", "DTSTART:20270105T100000Z", "DURATION:P999999999999999W"), single),
          team: cal(single),
        },
        calls: [["feed", window]],
      });
      assert.deepEqual(r.value.occurrences.map((o) => [o.calendar, o.uid]), [["shifts", "good"], ["shifts", "single"], ["team", "single"]]);
      assert.deepEqual(r.value.errors, [{ calendar: "shifts", error: "2 of its events or timezones could not be read and were left out" }]);
      assert.ok(stall < MAX_STALL_MS, `held up for ${stall} ms`);
    });

    test("list_subscribed_events: a hostile timezone hides nothing, in its own feed or another", async () => {
      const fine = zone("Office", "FREQ=YEARLY;BYMONTH=11;BYDAY=1SU");
      const { results: [r] } = await read({
        feeds: { bad: cal(zone("Office", NEVER), inZone("a", "Office"), single), fine: cal(fine, inZone("b", "Office")) },
        calls: [["feed", window]],
      });
      assert.deepEqual(r.value.occurrences.map((o) => o.uid).sort(), ["a", "b", "single"]);
      assert.equal(r.value.occurrences.find((o) => o.uid === "b").start, "2027-01-05T16:00:00.000Z");
      assert.equal(r.value.errors.length, 1);
    });
  });

  describe("a stopped event leaves nothing behind", { concurrency: 3 }, () => {
    const office = [
      "BEGIN:VTIMEZONE", "TZID:Office",
      "BEGIN:DAYLIGHT", "TZOFFSETFROM:-0600", "TZOFFSETTO:-0500", "DTSTART:20070311T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "END:DAYLIGHT",
      "BEGIN:STANDARD", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0600", "DTSTART:20071104T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "END:STANDARD",
      "END:VTIMEZONE",
    ];

    test("a feed's own timezone still gives the right time to the next events", async () => {
      // The next repeat is a million years away, and so are the clock changes to work out.
      const far = [...inZone("far", "Office").slice(0, -1), "RRULE:FREQ=YEARLY;INTERVAL=1000000", "END:VEVENT"];
      const weekly = [...inZone("weekly", "Office").slice(0, -1), "RRULE:FREQ=WEEKLY", "END:VEVENT"];
      const { results: [r] } = await read({ feeds: { shifts: cal(office, far, inZone("plain", "Office"), weekly) }, calls: [["feed", window]] });
      assert.deepEqual(starts(r.value.occurrences), [["plain", "2027-01-05T16:00:00.000Z"], ["weekly", "2027-01-05T16:00:00.000Z"]]);
      assert.equal(r.value.errors.length, 1);
    });

    test("a feed with very many timezones does not hold up the server after a bad event", async () => {
      const zones = Array.from({ length: 25_000 }, (_, i) => [`BEGIN:VTIMEZONE`, `TZID:z${i}`, "END:VTIMEZONE"]).flat();
      const { results: [r], stall } = await read({ feeds: { big: cal(zones, repeating("bad", "FREQ=MONTHLY;BYDAY=6MO"), single) }, calls: [["feed", window]] });
      assert.equal(r.value.errors.length, 1);
      assert.ok(stall < MAX_STALL_MS, `held up for ${stall} ms`);
    });

    test("a feed with very many changes to a series it lacks is read quickly", async () => {
      const changes = Array.from({ length: 3_000 }, () => movedIn("orphan")).flat();
      const { results: [r], stall } = await read({ feeds: { big: cal(changes) }, calls: [["feed", window]] });
      assert.ok(r.ms < 8_000, `${r.ms} ms`);
      assert.ok(stall < MAX_STALL_MS, `held up for ${stall} ms`);
    });

    test("ical.js's date caches are cleared", async () => {
      const files = [1, 2, 3].map((i) => cal(repeating(`bad${i}`, `FREQ=DAILY;BYDAY=${["MO", "TU", "WE"][i - 1]};BYMONTH=2;BYMONTHDAY=30`)));
      const { cached } = await read({ files, calls: [["list", window]] });
      assert.ok(cached < 5_000, `${cached} dates kept`);
    });

    test("another feed's event that differs only in an override or timezone is not skipped", async () => {
      const weekly = (uid) => [...inZone(uid, "Office").slice(0, -1), "RRULE:FREQ=WEEKLY", "END:VEVENT"];
      const endless = vevent("same", "RECURRENCE-ID;TZID=Office:20270105T100000", "DTSTART;TZID=Office:20270105T100000", "DURATION:P999999999999999W");
      const other = zone("Office", "FREQ=MONTHLY;BYMONTHDAY=1");
      const { results: [r] } = await read({
        feeds: { bad: cal(office, weekly("same"), endless), good: cal(office, weekly("same")), third: cal(other, weekly("same")) },
        calls: [["feed", window]],
      });
      assert.deepEqual(r.value.occurrences.map((o) => o.calendar), ["good", "third"]);
    });

    test("a busy machine does not make an ordinary event count as too slow", async (t) => {
      const { EventReader } = await import("@/lib/event-reader");
      t.mock.method(process, "cpuUsage", () => ({ user: 0, system: 0 }));
      t.mock.method(console, "warn", () => {});
      const spin = (ms) => {
        for (const until = performance.now() + ms; performance.now() < until; );
      };
      function* waiting() {
        for (let i = 0; i < 35; i++) {
          spin(100);
          yield;
        }
        return "read";
      }
      assert.equal(await new EventReader().read("many steps", "e", waiting), "read");
      assert.equal(await new EventReader().read("one step", "e", () => spin(700)), undefined);
      assert.equal(await new EventReader().read("one step", "e", () => "read"), "read");
    });
  });

  describe("find_free_slots fails rather than show a broken event as free", { concurrency: 3 }, () => {
    const change = (...lines) => vevent("weekly", "RECURRENCE-ID:20270105T100000Z", ...lines);
    const broken = {
      "an override without a start": cal(repeating("weekly", "FREQ=WEEKLY"), change()),
      "an override with a garbage start": cal(repeating("weekly", "FREQ=WEEKLY"), change("DTSTART;VALUE=TEXT:soon", "DTEND:20270105T110000Z")),
      "a rule that ical.js rejects": cal(repeating("weekly", "FREQ=MONTHLY;BYDAY=6MO")),
    };
    for (const [what, ics] of Object.entries(broken)) {
      test(what, async () => {
        const { results: [free, list] } = await read({ files: [ics, cal(good)], calls: [["free", window], ["list", window]] });
        assert.ok(free.error, JSON.stringify(free.value));
        assert.deepEqual(starts(list.value.occurrences), [["good", GOOD_START]]);
      });
    }

    test("but not for one that the server did not list, or a broken end after the window", async () => {
      const { results: [r] } = await read({
        files: [cal(good), cal(vevent("later", "DTSTART:20280105T100000Z", "DTEND;VALUE=TEXT:soon", "RRULE:FREQ=WEEKLY"))],
        nearby: [broken["an override without a start"]],
        calls: [["free", window]],
      });
      assert.equal(r.value?.length, 2, r.error);
    });
  });

  describe("one bad event does not fail the whole list", { concurrency: 3 }, () => {
    const broken = "FREQ=MONTHLY;BYDAY=6MO"; // ical.js throws on it
    test("list_events", async () => {
      const { results: [r], warnings } = await read({ files: [cal(repeating("bad", broken)), cal(good)], calls: [["list", window]] });
      assert.deepEqual(starts(r.value?.occurrences ?? []), [["good", GOOD_START]]);
      assert.equal(warnings.length, 1);
    });
    test("list_subscribed_events", async () => {
      const { results: [r] } = await read({ feeds: { shifts: cal(repeating("bad", broken), good) }, calls: [["feed", window]] });
      assert.deepEqual(starts(r.value.occurrences), [["good", GOOD_START]]);
    });
  });

  describe("many such events", { concurrency: 3 }, () => {
    test("asking again does not cost the time again", async () => {
      const files = [...Array.from({ length: 6 }, (_, i) => cal(repeating(`bad${i}`, NEVER))), cal(good)];
      const { results: [first, again], warnings } = await read({ files, calls: [["list", window], ["list", window]] });
      assert.deepEqual(starts(again.value.occurrences), [["good", GOOD_START]]);
      assert.ok(again.ms < first.ms / 4, `${first.ms} ms, then ${again.ms} ms`);
      assert.equal(warnings.length, 12); // still logged each time
    });

    test("one request stops within a minute, says so, and the next one gets further", async () => {
      const nearby = Array.from({ length: 110 }, (_, i) => cal(repeating(`bad${i}`, NEVER), movedIn(`bad${i}`)));
      const { results: [first, again], stall } = await read({ files: [cal(good)], nearby, calls: [["list", window], ["list", window]], killAfter: 90_000 });
      assert.match(first.error, /too many events.*try again/);
      assert.ok(first.ms < 60_000, `${first.ms} ms`);
      assert.deepEqual(starts(again.value.occurrences), [["good", GOOD_START]]);
      assert.ok(stall < MAX_STALL_MS, `held up for ${stall} ms`);
    });
  });

  describe("slow events", { concurrency: 3 }, () => {
    for (const duration of ["-P9000000D", "P90000000D"]) {
      test(`a duration of ${duration} on a repeating event does not hold up the server`, async () => {
        const slow = vevent("slow", "DTSTART:20200101T100000Z", `DURATION:${duration}`, "RRULE:FREQ=DAILY");
        const { results: [r], stall } = await read({ files: [cal(slow), cal(good)], calls: [["list", window]], killAfter: 40_000 });
        assert.deepEqual(starts(r.value.occurrences).at(-1), ["good", GOOD_START]);
        // The limit counts processor time, so a busy machine takes longer.
        assert.ok(r.ms < 40_000, `${r.ms} ms`);
        assert.ok(stall < MAX_STALL_MS, `held up for ${stall} ms`);
      });
    }

    test("many events that repeat every second do not hold up the server, or hide others for good", async () => {
      const files = Array.from({ length: 60 }, (_, i) =>
        cal(vevent(`flood${i}`, "DTSTART:20270104T000001Z", "DTEND:20270104T000001Z", "RRULE:FREQ=SECONDLY")));
      const { results, stall } = await read({ files: [...files, cal(good)], calls: [["list", window], ["list", window]], killAfter: 40_000 });
      const last = results.at(-1);
      assert.ok(results[0].ms < 60_000, `${results[0].ms} ms`);
      assert.deepEqual(starts(last.value?.occurrences ?? []).at(-1), ["good", GOOD_START]);
      assert.ok(stall < MAX_STALL_MS, `held up for ${stall} ms`);
    });

    test("200 daily series from 2004 are all listed", async () => {
      const files = Array.from({ length: 200 }, (_, i) =>
        cal(vevent(`d${i}`, "DTSTART;TZID=America/Chicago:20040105T090000", "DURATION:PT30M", "RRULE:FREQ=DAILY")));
      const { results: [r], warnings } = await read({ files, calls: [["list", window]], killAfter: 80_000 });
      assert.equal(r.value.occurrences.length, 200 * 7);
      assert.deepEqual(warnings, []);
      assert.ok(r.ms < 80_000, `${r.ms} ms`);
    });
  });

  // These pass with and without the limits.
  describe("ordinary events", { concurrency: 3 }, () => {
    const leap = "2028-02-29T10:00:00.000Z";
    const year = ["2028-01-01T00:00:00Z", "2029-01-01T00:00:00Z"];
    for (const rule of ["FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29"]) {
      test(`${rule} is found in leap years only`, async () => {
        const event = vevent("leap", "DTSTART:19960229T100000Z", "DTEND:19960229T110000Z", `RRULE:${rule}`);
        const { results, warnings } = await read({
          files: [cal(event)],
          feeds: { birthdays: cal(event) },
          calls: [["list", year], ["list", window], ["feed", ["2028-01-01T00:00:00Z", "2028-12-01T00:00:00Z"]]],
        });
        assert.deepEqual(starts(results[0].value.occurrences), [["leap", leap]]);
        assert.deepEqual(results[1].value.occurrences, []);
        assert.deepEqual(starts(results[2].value.occurrences), [["leap", leap]]);
        assert.deepEqual(warnings, []);
      });
    }

    test("an old override moved into the window, or one for all later slots, is still found", async () => {
      const old = (...more) => vevent("old", "DTSTART:20200107T100000Z", "DTEND:20200107T110000Z", ...more);
      const moved = old("RECURRENCE-ID:20200114T100000Z", "SUMMARY:Moved").map((l) => l.replace(/^(DT\w+):20200107/, "$1:20270106"));
      const later = vevent("old", "RECURRENCE-ID;RANGE=THISANDFUTURE:20200121T100000Z", "DTSTART:20200121T150000Z", "DTEND:20200121T160000Z");
      const { results: [a] } = await read({ files: [cal(old("RRULE:FREQ=WEEKLY"), moved)], calls: [["list", window]] });
      assert.deepEqual(starts(a.value.occurrences), [["old", "2027-01-06T10:00:00.000Z"], ["old", GOOD_START]]);
      const { results: [b] } = await read({ files: [cal(old("RRULE:FREQ=WEEKLY"), later)], calls: [["list", window]] });
      assert.deepEqual(starts(b.value.occurrences), [["old", "2027-01-05T15:00:00.000Z"]]);
    });

    test("an event that lasts for weeks is listed when it began long before the window", async () => {
      const long = vevent("long", "DTSTART:20261115T100000Z", "DTEND:20270108T100000Z", "RRULE:FREQ=YEARLY");
      const { results: [r] } = await read({ files: [cal(long)], calls: [["list", window]] });
      assert.deepEqual(starts(r.value.occurrences), [["long", "2026-11-15T10:00:00.000Z"]]);
    });

    test("a feed's own timezone, also with rules from 1601, gives the right time", async () => {
      const outlook = zone("Office", "FREQ=YEARLY;BYMONTH=11;BYDAY=1SU").map((l) => l.replace("19700101", "16010101"));
      const { results: [r] } = await read({ feeds: { work: cal(outlook, inZone("a", "Office")) }, calls: [["feed", window]] });
      assert.deepEqual(starts(r.value.occurrences), [["a", "2027-01-05T16:00:00.000Z"]]);
      assert.deepEqual(r.value.errors, []);
    });

    test("a feed with thousands of events is read whole", async () => {
      const events = Array.from({ length: 5_000 }, (_, i) =>
        vevent(`e${i}`, "DTSTART:20270105T100000Z", "DTEND:20270105T110000Z", `DESCRIPTION:${"text ".repeat(10)}`));
      const past = events.flat().map((l) => l.replace(/^(DTSTART|DTEND):2027/, "$1:2020"));
      const { results: [r] } = await read({
        feeds: { now: cal(events.slice(0, 900).flat()), past: cal(past) },
        calls: [["feed", window]],
      });
      assert.equal(r.value.occurrences.length, 900);
      assert.deepEqual(r.value.errors, []);
    });
  });
}
