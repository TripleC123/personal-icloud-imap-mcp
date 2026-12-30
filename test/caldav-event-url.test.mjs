import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");

// A made-up CalDAV account behind a stubbed fetch. It mimics iCloud: the home
// set is on a partition host, and calendar and event hrefs are relative.
const HOST = "https://caldav.icloud.com";
const HOME = "/123/calendars/";
const CALS = { work: `${HOME}work/`, shared: `${HOME}0a1b2c/`, at: `${HOME}me%40example/` };
const ICS = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:e1", "SUMMARY:Old",
  "DTSTART:20270101T100000Z", "DTEND:20270101T110000Z", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

let requests = [];
let calendars = Object.values(CALS);
let writeStatus = 204;

const xml = (body) =>
  new Response(
    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`,
    { status: 207, headers: { "content-type": "application/xml" } },
  );
const item = (href, props) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const method = (init.method ?? "GET").toUpperCase();
  const body = typeof init.body === "string" ? init.body : "";
  requests.push({ method, url, headers: new Headers(init.headers), body });
  const path = new URL(url).pathname;
  if (path.startsWith("/.well-known")) return new Response("", { status: 404 });
  if (method === "PROPFIND") {
    if (body.includes("current-user-principal")) {
      return xml(item("/", "<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>"));
    }
    if (body.includes("calendar-home-set")) {
      return xml(item("/123/principal/", `<c:calendar-home-set><d:href>https://p01-caldav.icloud.com:443${HOME}</d:href></c:calendar-home-set>`));
    }
    if (body.includes("supported-report-set")) return xml(item(path, "<d:supported-report-set/>"));
    return xml(
      calendars
        .map((c) =>
          item(c, '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>c</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>'),
        )
        .join(""),
    );
  }
  if (method === "REPORT") {
    const href = body.match(/href>([^<]+)</)[1];
    return xml(item(href, `<d:getetag>"1"</d:getetag><c:calendar-data><![CDATA[${ICS}]]></c:calendar-data>`));
  }
  if (method === "PUT" || method === "DELETE") {
    return new Response(null, { status: writeStatus, headers: { etag: '"2"' } });
  }
  return new Response("", { status: 404 });
};

const { createEvent, updateEvent, deleteEvent } = await import("@/lib/caldav");
const { encrypt } = await import("@/lib/crypto");
const acc = { caldavUrl: HOST, username: "u@example.com", passwordEnc: encrypt("app-password") };

beforeEach(() => {
  requests = [];
  calendars = Object.values(CALS);
  writeStatus = 204;
});

const work = HOST + CALS.work;
const writes = () => requests.filter((r) => ["PUT", "DELETE", "REPORT"].includes(r.method));
const update = (url, calendar = work) => updateEvent(acc, calendar, url, '"1"', { summary: "New" });

const REFUSED = {
  "foreign host": `https://evil.test${CALS.work}e1.ics`,
  "host with a suffix": `https://caldav.icloud.com.evil.test${CALS.work}e1.ics`,
  "host with a prefix": `https://evilcaldav.icloud.com${CALS.work}e1.ics`,
  "host used as a user name": `https://caldav.icloud.com@evil.test${CALS.work}e1.ics`,
  "partition host": `https://p99-caldav.icloud.com${CALS.work}e1.ics`,
  "trailing dot": `https://caldav.icloud.com.${CALS.work}e1.ics`,
  "http": `http://caldav.icloud.com${CALS.work}e1.ics`,
  "other port": `https://caldav.icloud.com:8443${CALS.work}e1.ics`,
  "not a URL": "e1.ics",
  "..": `${work}../e1.ics`,
  ".. that lands back inside": `${work}x/../e1.ics`,
  "encoded ..": `${work}%2e%2E/e1.ics`,
  "backslash ..": `${work}..\\e1.ics`,
  "tab-split ..": `${work}.\t./e1.ics`,
  ".. before trailing space": `${work}x/.. `,
  "encoded slash ..": `${work}..%2f..%2fe1.ics`,
  "double-encoded ..": `${work}%252e%252e%252fe1.ics`,
  "..;": `${work}..;/e1.ics`,
  "encoded ..; name": `${work}%2e%2e;x`,
  "user name and password": `https://a:b@caldav.icloud.com${CALS.work}e1.ics`,
  "query": `${work}e1.ics?x=1`,
  "fragment": `${work}e1.ics#x`,
  "sibling with a longer name": `${HOST}${HOME}work2/e1.ics`,
  "another user": `${HOST}/999/calendars/work/e1.ics`,
  "nested path": `${work}sub/e1.ics`,
  "doubled slash": `${work}/e1.ics`,
  "name that is only a slash": `${work}%2F`,
  "name that is only slashes, encoded twice": `${work}%252F%252f`,
  "name that is only a backslash": `${work}%5C`,
  "name that is only parameters": `${work};x.ics`,
  "name that is only encoded parameters": `${work}%3Bx.ics`,
  "name that is only a space": `${work}%20`,
  "name that is only a null": `${work}%00`,
  "dots and a space": `${work}..%20`,
  "the calendar itself": work,
  "the calendar without a slash": work.slice(0, -1),
  "the calendar home": HOST + HOME,
};

for (const [name, url] of Object.entries(REFUSED)) {
  test(`refused, nothing sent to it: ${name}`, async () => {
    for (const call of [() => update(url), () => deleteEvent(acc, url, '"1"')]) {
      requests = [];
      await assert.rejects(call(), /not an event in one of this account's calendars/);
      assert.deepEqual(writes(), []);
      for (const r of requests) {
        assert.match(new URL(r.url).host, /^(p01-)?caldav\.icloud\.com$/);
        assert.doesNotMatch(r.url, /e1\.ics/);
      }
    }
  });
}

test("refused: a calendar directly inside another one", async () => {
  calendars = [CALS.work, `${CALS.work}inner/`];
  await assert.rejects(deleteEvent(acc, `${work}inner`), /not an event/);
  assert.deepEqual(writes(), []);
});

test("the address sent is the server's, not the caller's spelling", async () => {
  await deleteEvent(acc, `${HOST}${HOME}me@example/e1.ics`);
  assert.equal(requests.at(-1).url, `${HOST}${CALS.at}e1.ics`);
  await update(`${HOST}${HOME}me@example/e1.ics`, `${HOST}${CALS.at}`);
  assert.equal(requests.at(-1).url, `${HOST}${CALS.at}e1.ics`);
});

test("a new event can be updated and deleted with the address returned", async () => {
  const { url } = await createEvent(acc, work, {
    summary: "New", start: "2027-01-01T10:00:00Z", end: "2027-01-01T11:00:00Z",
  });
  assert.equal(url, requests.at(-1).url);
  await update(url);
  await deleteEvent(acc, url);
  assert.equal(requests.at(-1).method, "DELETE");
});

test("refused when the calendar list cannot be read", async () => {
  calendars = [];
  await assert.rejects(deleteEvent(acc, `${work}e1.ics`), /could not read/);
  assert.deepEqual(writes(), []);
});

test("update still writes to the event", async () => {
  assert.deepEqual(await update(`${work}e1.ics`), { url: `${work}e1.ics`, etag: '"2"' });
  const put = requests.at(-1);
  assert.equal(put.method, "PUT");
  assert.equal(put.url, `${work}e1.ics`);
  assert.equal(put.headers.get("if-match"), '"1"');
  assert.match(put.headers.get("authorization"), /^Basic /);
  assert.match(put.body, /SUMMARY:New/);
});

test("delete works with and without an etag", async () => {
  assert.deepEqual(await deleteEvent(acc, `${work}e1.ics`, '"1"'), { ok: true });
  assert.equal(requests.at(-1).method, "DELETE");
  assert.equal(requests.at(-1).url, `${work}e1.ics`);
  assert.equal(requests.at(-1).headers.get("if-match"), '"1"');
  await deleteEvent(acc, `${work}e1.ics`);
  assert.equal(requests.at(-1).headers.get("if-match"), null);
});

const ACCEPTED = {
  "shared calendar": `${HOST}${CALS.shared}e1.ics`,
  "@ in the name": `${work}a@imap-mcp.ics`,
  "%40 in the name": `${work}a%40imap-mcp.ics`,
  "space in the name": `${work}a%20b.ics`,
  "slash inside the id": `${work}a%2Fb.ics`,
  "dots inside the name": `${work}a..b.ics`,
  "@ where the server says %40": `${HOST}${HOME}me@example/e1.ics`,
  "upper-case host and default port": `https://CALDAV.iCloud.com:443${CALS.work}e1.ics`,
};

for (const [name, url] of Object.entries(ACCEPTED)) {
  test(`allowed: ${name}`, async () => {
    await deleteEvent(acc, url);
    const sent = requests.at(-1);
    assert.equal(sent.method, "DELETE");
    assert.equal(new URL(sent.url).host, "caldav.icloud.com");
    assert.equal(new URL(sent.url).pathname.split("/").at(-1), new URL(url).pathname.split("/").at(-1));
    await update(url, `${HOST}${CALS.shared}`);
    assert.equal(requests.at(-1).method, "PUT");
  });
}

test("a stale etag still says to re-fetch", async () => {
  writeStatus = 412;
  await assert.rejects(deleteEvent(acc, `${work}e1.ics`, '"0"'), /412 Precondition Failed/);
  await assert.rejects(update(`${work}e1.ics`), /412 Precondition Failed/);
});
