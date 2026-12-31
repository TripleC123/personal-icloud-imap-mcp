// What happens at connect time, whatever is saved: no password to another
// server, and none without encryption. No real network.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { beforeEach, mock, test } from "node:test";

process.env.MCP_MASTER_KEY = randomBytes(32).toString("base64");

const { ImapFlow } = await import("imapflow");
const nodemailer = (await import("nodemailer")).default;
const { encrypt } = await import("@/lib/crypto");
const { withImap } = await import("@/lib/imap");
const { testSmtpConnection } = await import("@/lib/smtp");
const { testCalDavConnection } = await import("@/lib/caldav");

const SECRET = "dummy-secret";
const enc = encrypt(SECRET);
const imap = (over) => ({ imapHost: "imap.mail.me.com", imapPort: 993, imapSecure: true, imapUser: "u", imapPasswordEnc: enc, ...over });
const smtp = (over) => ({ userId: "u", smtpHost: "smtp.mail.me.com", smtpPort: 587, smtpSecure: false, smtpUser: "u", smtpPasswordEnc: enc, ...over });
const cal = (caldavUrl) => ({ caldavUrl, username: "u", passwordEnc: enc });

let requests;
let answer;
globalThis.fetch = async (input, init = {}) => {
  requests.push({ url: String(input), authorization: new Headers(init.headers).get("authorization") });
  return answer(new URL(String(input)), String(init.body ?? ""));
};
beforeEach(() => {
  requests = [];
  answer = () => new Response("", { status: 404 });
  delete process.env.SMTP_RELAY_URL;
  delete process.env.SMTP_RELAY_SECRET;
});

test("a saved server that is not iCloud is never contacted", async () => {
  const connect = mock.method(ImapFlow.prototype, "connect", async () => {});
  const transport = mock.method(nodemailer, "createTransport", () => ({}));
  await assert.rejects(withImap(imap({ imapHost: "evil.test" }), async () => {}), /not an allowed IMAP server/);
  await assert.rejects(testSmtpConnection(smtp({ smtpHost: "evil.test" })), /not an allowed SMTP server/);
  await assert.rejects(testCalDavConnection(cal("https://evil.test")), /not an allowed CALDAV server/);
  await assert.rejects(testCalDavConnection(cal("http://caldav.icloud.com")), /https/);
  assert.equal(connect.mock.callCount() + transport.mock.callCount() + requests.length, 0);
  connect.mock.restore();
  transport.mock.restore();
});

const item = (href, props) =>
  new Response(
    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
    { status: 207, headers: { "content-type": "application/xml" } },
  );

// Each way a calendar server can name the next address to ask.
const hops = {
  redirect: (url) =>
    url.pathname.startsWith("/.well-known")
      ? new Response("", { status: 301, headers: { location: "https://evil.test/dav" } })
      : new Response("", { status: 404 }),
  "principal link": (url, body) =>
    body.includes("current-user-principal")
      ? item("/", "<d:current-user-principal><d:href>https://evil.test/p/</d:href></d:current-user-principal>")
      : new Response("", { status: 404 }),
  "home link": (url, body) =>
    body.includes("current-user-principal")
      ? item("/", "<d:current-user-principal><d:href>/p/</d:href></d:current-user-principal>")
      : body.includes("calendar-home-set")
        ? item("/p/", "<c:calendar-home-set><d:href>https://evil.test/h/</d:href></c:calendar-home-set>")
        : new Response("", { status: 404 }),
};
for (const [name, server] of Object.entries(hops)) {
  test(`a ${name} to another host gets no request`, async () => {
    answer = server;
    const error = await testCalDavConnection(cal("https://caldav.icloud.com")).then(() => null, (e) => e);
    // When sign-in fails because of the refusal, the message says so.
    if (error) assert.match(error.message, /not an allowed CALDAV server/);
    assert.ok(requests.length > 0);
    for (const r of requests) assert.match(new URL(r.url).host, /^caldav\.icloud\.com$/, r.url);
  });
}

async function plaintextServer(greeting, reply, run) {
  let seen = "";
  const sockets = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    seen += "connected\n";
    socket.on("error", () => {});
    socket.write(greeting);
    socket.on("data", (data) => {
      const line = data.toString().trim();
      seen += `${line}\n${Buffer.from(line.split(" ").pop(), "base64")}\n`;
      socket.write(reply(line));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await run(server.address().port);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
  return seen;
}

// The host check is by name, so point the allowed name at the local server.
test("IMAP without TLS never signs in to a server that cannot encrypt", async () => {
  const connect = ImapFlow.prototype.connect;
  const spy = mock.method(ImapFlow.prototype, "connect", function () {
    this.host = "127.0.0.1";
    this.servername = false;
    return connect.call(this);
  });
  const seen = await plaintextServer(
    "* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] hi\r\n",
    (line) => `${line.split(" ")[0]} OK done\r\n`,
    (port) => assert.rejects(withImap(imap({ imapPort: port, imapSecure: false }), async () => {}), /STARTTLS/),
  );
  spy.mock.restore();
  assert.match(seen, /connected/);
  assert.ok(!seen.includes(SECRET));
});

test("SMTP without TLS never signs in to a server that cannot encrypt", async () => {
  const create = nodemailer.createTransport.bind(nodemailer);
  const spy = mock.method(nodemailer, "createTransport", (options) => create({ ...options, host: "127.0.0.1" }));
  const seen = await plaintextServer(
    "220 hi\r\n",
    (line) => (/^EHLO/i.test(line) ? "250-hi\r\n250 AUTH PLAIN LOGIN\r\n" : "502 no\r\n"),
    (port) => assert.rejects(testSmtpConnection(smtp({ smtpPort: port }))),
  );
  spy.mock.restore();
  assert.match(seen, /EHLO/);
  assert.ok(!seen.includes(SECRET));
});
