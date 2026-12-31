import "./hooks.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { viewMessage, omitDataImages } = await import("@/lib/inline-images");

// Made-up picture bytes: deterministic, so exact-byte checks mean something.
const pixels = (n, seed = 11) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + seed) & 0xff));
const PNG = pixels(30 * 1024); // over 20KB, so it is listed when it has no attachment to match
const SMALL = pixels(2 * 1024, 5); // under 20KB, so it gets a note only
const JPEG = pixels(30 * 1024, 99);

const b64 = (buf) => buf.toString("base64");
const folded = (buf) => b64(buf).match(/.{1,76}/g).join("\r\n");
const crlf = (s) => s.replace(/\r?\n/g, "\r\n");

// A raw message; the header block is shared by every test.
const mail = (headers, body) =>
  Buffer.from(crlf(`From: sender@example.com\nTo: reader@example.com\nSubject: test\nMIME-Version: 1.0\n${headers}\n\n${body}`));
const htmlMail = (html) => mail("Content-Type: text/html; charset=utf-8", html);
const multipart = (boundary, parts) =>
  parts.map((p) => `--${boundary}\n${p}\n`).join("") + `--${boundary}--\n`;

const note = (type, size, index) =>
  `omitted-image:${type};size=${size}${index === undefined ? "" : `;attachment=${index}`}`;

test("a cid: JPEG attachment is shortened in the HTML and listed as it was", async () => {
  const view = await viewMessage(
    mail(
      "Content-Type: multipart/related; boundary=R",
      multipart("R", [
        `Content-Type: text/html; charset=utf-8\n\n<p><img src="cid:pic1@example.com"></p>`,
        `Content-Type: image/jpeg\nContent-ID: <pic1@example.com>\nContent-Transfer-Encoding: base64\nContent-Disposition: inline; filename="pic.jpg"\n\n${folded(JPEG)}`,
      ]),
    ),
  );
  assert.equal(view.html, `<p><img src="${note("image/jpeg", "30KB", 0)}"></p>`);
  assert.ok(!view.html.includes("base64") && !view.html.includes(b64(JPEG).slice(0, 20)));
  assert.equal(view.files.length, 1);
  assert.equal(view.files[0].filename, "pic.jpg");
  assert.equal(view.files[0].contentType, "image/jpeg");
  assert.equal(view.files[0].contentId, "<pic1@example.com>");
  assert.equal(view.files[0].isInline, true);
  assert.ok(view.files[0].content.equals(JPEG));
});

test("a literal data: picture over 20KB is appended after a real attachment, with exact bytes", async () => {
  const pdf = Buffer.from("%PDF-1.4 made-up contents");
  const view = await viewMessage(
    mail(
      "Content-Type: multipart/mixed; boundary=M",
      multipart("M", [
        `Content-Type: text/html; charset=utf-8\n\n<p><img src="data:image/png;base64,${b64(PNG)}"></p>`,
        `Content-Type: application/pdf; name="report.pdf"\nContent-Transfer-Encoding: base64\nContent-Disposition: attachment; filename="report.pdf"\n\n${b64(pdf)}`,
      ]),
    ),
  );
  assert.equal(view.files.length, 2);
  assert.equal(view.files[0].filename, "report.pdf");
  assert.ok(view.files[0].content.equals(pdf));
  assert.equal(view.files[1].filename, "inline-image-1.png");
  assert.equal(view.files[1].contentType, "image/png");
  assert.equal(view.files[1].size, PNG.length);
  assert.equal(view.files[1].contentId, null);
  assert.equal(view.files[1].isInline, true);
  assert.ok(view.files[1].content.equals(PNG));
  assert.equal(view.html, `<p><img src="${note("image/png", "30KB", 1)}"></p>`);
});

test("a small literal picture gets a note with no attachment number and is not listed", async () => {
  const view = await viewMessage(htmlMail(`<img src="data:image/png;base64,${b64(SMALL)}">`));
  assert.equal(view.html, `<img src="${note("image/png", "2KB")}">`);
  assert.equal(view.files.length, 0);
  assert.equal(omitDataImages(`x data:image/png;base64,${b64(SMALL)} y`), `x ${note("image/png", "2KB")} y`);
});

test("the same big literal picture used twice is listed once", async () => {
  const uri = `data:image/png;base64,${b64(PNG)}`;
  const view = await viewMessage(htmlMail(`<img src="${uri}"> and <img src="${uri}">`));
  assert.equal(view.files.length, 1);
  assert.equal(view.html, `<img src="${note("image/png", "30KB", 0)}"> and <img src="${note("image/png", "30KB", 0)}">`);
  assert.ok(view.files[0].content.equals(PNG));
});

test("a literal picture identical to a real attachment points at that attachment", async () => {
  const view = await viewMessage(
    mail(
      "Content-Type: multipart/mixed; boundary=M",
      multipart("M", [
        `Content-Type: text/html; charset=utf-8\n\n<img src="data:image/png;base64,${b64(PNG)}">`,
        `Content-Type: image/png; name="logo.png"\nContent-Transfer-Encoding: base64\nContent-Disposition: attachment; filename="logo.png"\n\n${folded(PNG)}`,
      ]),
    ),
  );
  assert.equal(view.files.length, 1);
  assert.equal(view.files[0].filename, "logo.png");
  assert.equal(view.html, `<img src="${note("image/png", "30KB", 0)}">`);
});

test("an HTML-only mail has both text and html clean, with one listed file", async () => {
  const view = await viewMessage(htmlMail(`<p>Hi</p><img src="data:image/png;base64,${b64(PNG)}">`));
  assert.ok(view.html.includes(note("image/png", "30KB", 0)));
  assert.ok(view.text !== null && !view.text.includes("data:image") && !view.text.includes("base64"));
  assert.ok(view.text.includes(note("image/png", "30KB", 0)));
  assert.equal(view.files.length, 1);
  assert.ok(view.files[0].content.equals(PNG));
});

test("an unquoted src is shortened", async () => {
  const view = await viewMessage(htmlMail(`<img src=data:image/png;base64,${b64(SMALL)}>`));
  assert.equal(view.html, `<img src=${note("image/png", "2KB")}>`);
});

test("a single-quoted src is shortened", async () => {
  const view = await viewMessage(htmlMail(`<img src='data:image/png;base64,${b64(SMALL)}'>`));
  assert.equal(view.html, `<img src='${note("image/png", "2KB")}'>`);
});

test("srcset keeps both candidates and their 1x and 2x descriptors", async () => {
  const big = pixels(3 * 1024, 42);
  const view = await viewMessage(
    htmlMail(`<img srcset="data:image/png;base64,${b64(SMALL)} 1x, data:image/png;base64,${b64(big)} 2x">`),
  );
  assert.equal(
    view.html,
    `<img srcset="${note("image/png", "2KB")} 1x, ${note("image/png", "3KB")} 2x">`,
  );
  assert.equal(view.files.length, 0);
});

test("a bare CSS url(data:...) is shortened", async () => {
  const view = await viewMessage(htmlMail(`<div style="background:url(data:image/png;base64,${b64(SMALL)})"></div>`));
  assert.equal(view.html, `<div style="background:url(${note("image/png", "2KB")})"></div>`);
});

test("a CSS url() with &quot; quotes is shortened", async () => {
  const view = await viewMessage(
    htmlMail(`<div style="background:url(&quot;data:image/png;base64,${b64(SMALL)}&quot;)"></div>`),
  );
  assert.equal(view.html, `<div style="background:url(&quot;${note("image/png", "2KB")}&quot;)"></div>`);
});

test("base64 folded over 76-character lines is decoded whole", async () => {
  const view = await viewMessage(htmlMail(`<img src="data:image/png;base64,${folded(PNG)}">`));
  assert.equal(view.html, `<img src="${note("image/png", "30KB", 0)}">`);
  assert.equal(view.files.length, 1);
  assert.ok(view.files[0].content.equals(PNG));
});

test("an uppercase DATA:IMAGE/PNG;BASE64 header is recognised", async () => {
  const view = await viewMessage(htmlMail(`<img src="DATA:IMAGE/PNG;BASE64,${b64(PNG)}">`));
  assert.equal(view.html, `<img src="${note("image/png", "30KB", 0)}">`);
  assert.equal(view.files[0].contentType, "image/png");
  assert.ok(view.files[0].content.equals(PNG));
});

test("a percent-encoded SVG is decoded and listed as its exact text", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg">${"<rect/>".repeat(3000)}</svg>`;
  const view = await viewMessage(
    htmlMail(`<img src="data:image/svg+xml,${encodeURIComponent(svg)}">`),
  );
  assert.equal(
    view.html,
    `<img src="${note("image/svg+xml", `${Math.round(Buffer.byteLength(svg) / 1024)}KB`, 0)}">`,
  );
  assert.equal(view.files[0].contentType, "image/svg+xml");
  assert.equal(view.files[0].content.toString("utf8"), svg);
});

test("a plain UTF-8 SVG gets a note with its byte size and is not listed", async () => {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg'><text>café</text></svg>`;
  const view = await viewMessage(htmlMail(`<img src="data:image/svg+xml;utf8,${svg}">`));
  assert.equal(view.html, `<img src="${note("image/svg+xml", `${Buffer.byteLength(svg)}B`)}">`);
  assert.equal(view.files.length, 0);
});

test("short non-picture data: URLs and prose mentioning data:image are left alone", async () => {
  const TINY = Buffer.alloc(300, 7);
  const html = [
    `<a href="data:application/pdf;base64,${b64(TINY)}">pdf</a>`,
    `<link href="data:font/woff2;base64,${b64(TINY)}">`,
    `<p>The data:image/png prefix is not a picture here.</p>`,
    `<img src="metadata:image/png;base64,AAAA">`,
  ].join("\n");
  const view = await viewMessage(htmlMail(html));
  assert.equal(view.html, html);
  assert.equal(view.files.length, 0);
});

test("an unmatched cid: and a cid: to an SVG attachment are left alone", async () => {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"/>`);
  const view = await viewMessage(
    mail(
      "Content-Type: multipart/related; boundary=R",
      multipart("R", [
        `Content-Type: text/html; charset=utf-8\n\n<img src="cid:nobody@example.com"><img src="cid:logo@example.com">`,
        `Content-Type: image/svg+xml\nContent-ID: <logo@example.com>\nContent-Transfer-Encoding: base64\nContent-Disposition: inline; filename="logo.svg"\n\n${b64(svg)}`,
      ]),
    ),
  );
  assert.equal(view.html, `<img src="cid:nobody@example.com"><img src="cid:logo@example.com">`);
  assert.equal(view.files.length, 1);
  assert.equal(view.files[0].filename, "logo.svg");
  assert.equal(view.files[0].contentType, "image/svg+xml");
});

test("words after an image in plain text survive", async () => {
  const view = await viewMessage(
    mail(
      "Content-Type: text/plain; charset=utf-8",
      `Here it is: data:image/png;base64,${b64(PNG)} and the words after it stay.`,
    ),
  );
  assert.equal(view.text, `Here it is: ${note("image/png", "30KB", 0)} and the words after it stay.`);
  assert.equal(view.files.length, 1);
});

test("a 20 MB literal picture is handled in under 5 seconds", async () => {
  const big = Buffer.alloc(20 * 1024 * 1024, 3);
  const source = htmlMail(`<img src="data:image/png;base64,${b64(big)}">`);
  const started = performance.now();
  const view = await viewMessage(source);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `took ${elapsed} ms`);
  assert.equal(view.html, `<img src="${note("image/png", "20.0MB", 0)}">`);
  assert.equal(view.files[0].content.length, big.length);
});

test("100000 repetitions of data:image/ are handled in under 5 seconds", async () => {
  const text = "data:image/".repeat(100000);
  const started = performance.now();
  const out = omitDataImages(text);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `took ${elapsed} ms`);
  assert.equal(out, text);
});

test("the line after a folded picture in plain text survives whole", () => {
  const folded = Buffer.alloc(30 * 1024, 7).toString("base64").replace(/.{76}/g, "$&\r\n");
  for (const after of ["See you soon", "Thanks", "\r\nRegards,"]) {
    const out = omitDataImages(`pic: data:image/png;base64,${folded}\r\n${after}`);
    assert.ok(out.endsWith(`\r\n${after}`));
  }
});

const bytes = (n) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7919 + (i >> 8) * 31) % 256));
const rawHtml = (body) => Buffer.from(`From: a@example.com\r\nContent-Type: text/html\r\n\r\n${body}\r\n`);
const wrap = (s, n) => s.replace(new RegExp(`.{${n}}`, "g"), "$&\r\n");

test("crafted headers cannot stall the scan", () => {
  for (const gap of [" ".repeat(200), " ".repeat(100_000)]) {
    const input = "data:image/png" + (";" + gap).repeat(10) + "x";
    const started = Date.now();
    omitDataImages(input.repeat(3));
    assert.ok(Date.now() - started < 2000);
  }
});

test("many SVG openings with no closing tag stay quick", () => {
  const started = Date.now();
  omitDataImages("data:image/svg+xml,<svg ".repeat(50_000));
  assert.ok(Date.now() - started < 5000);
});

test("a folded picture comes back whole whatever its last line's length", async () => {
  for (let n = 30000; n < 30120; n++) {
    const b64 = bytes(n).toString("base64");
    const v = await viewMessage(rawHtml(`<img src="data:image/png;base64,${wrap(b64, 76)}">`));
    assert.ok(v.files[0].content.equals(bytes(n)), `size ${n}`);
    assert.doesNotMatch(v.html, /[A-Za-z0-9+/]{16}/);
    assert.equal(omitDataImages(`data:image/png;base64,${wrap(b64, 76)}\r\nDave`).endsWith("\r\nDave"), true);
  }
});

test("shapes that used to leak", async () => {
  const b64 = bytes(90_000).toString("base64");
  const img = (inner) => `<img src="${inner}">`;
  for (const body of [
    img(`data:image/png;base64, ${b64}`),
    wrap(img(`data:image/png;base64,${b64}`), 76),
    wrap(img(`data:image/png;base64,${b64}`), 998),
    img(`data:image/png;base64,${wrap(b64, 32)}`),
    `<img src='data:image/png;name=my photo.png;base64,${b64}'>`,
    img(`data:image/png;name=IMG(1).png;base64,${b64}`),
  ]) {
    const v = await viewMessage(rawHtml(body));
    assert.ok(v.html.length < 400, `${body.slice(0, 60)} left ${v.html.length}`);
    assert.ok((v.text ?? "").length < 400);
    assert.equal(v.files.length, 1);
    assert.equal(v.files[0].size, 90_000);
  }
});

test("writing around a data: mention is left alone", () => {
  for (const text of [
    "Use 'data:image/png, then the bytes. Meet me at 5pm. The code is 4471. Don't be late",
    "Wrap it as (data:image/svg+xml, and so on.\nRent is due Friday, $900.\nCall me :)",
    "(data:image/png, data:image/jpeg, or a normal link)",
    "src=data:image/png;base64,YOUR_DATA here",
    "[data:image/png;base64, see the attached file for what I mean by this]",
    '<td background=data:image/svg+xml,abc>keep me</td>',
  ]) {
    assert.equal(omitDataImages(text), text);
  }
});

test("a separator line after a picture stays", () => {
  const b64 = bytes(3000).toString("base64");
  for (const line of ["_".repeat(50), "-".repeat(50)]) {
    assert.ok(omitDataImages(`data:image/png;base64,${b64}\r\n${line}`).endsWith(`\r\n${line}`));
  }
});

test("an SVG with brackets inside url() is replaced whole", async () => {
  const { html } = await viewMessage(
    htmlMail(`<style>a{b:url("data:image/svg+xml;utf8,<svg><g transform='rotate(45)'/></svg>")}</style> end`),
  );
  assert.match(html, /^<style>a\{b:url\("omitted-image:image\/svg\+xml;size=\d+B"\)\}<\/style> end$/);
});

test("pictures are listed only when over 20 KB", async () => {
  const listed = async (n) =>
    (await viewMessage(rawHtml(`<img src="data:image/png;base64,${bytes(n).toString("base64")}">`))).files.length;
  assert.equal(await listed(20 * 1024), 0);
  assert.equal(await listed(20 * 1024 + 1), 1);
});

test("base64 written with entities is read", () => {
  const b64 = bytes(3000).toString("base64").replace(/\+/g, "&#43;");
  assert.equal(omitDataImages(`<img src="data:image/png;base64,${b64}">`), '<img src="omitted-image:image/png;size=3KB">');
});

test("millions of blank lines do not overflow the stack", async () => {
  const gap = "\n".repeat(12_000_000);
  for (const body of [`<img src="data:image/png;base64,${gap}">`, `<img src=data:image/png;base64,${gap}>`]) {
    await viewMessage(rawHtml(body));
  }
});

test("writing after a self-closing SVG stays", async () => {
  const body =
    `<img src="data:image/svg+xml,%3csvg%20height=%27400%27/%3e"><p>Rent of $4,200 is due Friday.</p>` +
    `<img src="data:image/svg+xml,%3Csvg%3E%3Cpath/%3E%3C/svg%3E"><p>End</p>`;
  const v = await viewMessage(rawHtml(body));
  assert.match(v.html, /Rent of \$4,200 is due Friday/);
  assert.match(v.text, /Rent of \$4,200 is due Friday/);
});

test("a folded picture inside a quotation does not reach the text", async () => {
  const b64 = bytes(30_000).toString("base64");
  for (const width of [32, 76, 998]) {
    const body = `<blockquote><blockquote>q <img src="data:image/png;base64,${wrap(b64, width)}"> tail</blockquote></blockquote>`;
    const v = await viewMessage(rawHtml(body));
    assert.ok(v.text.length < 200, `width ${width}: ${v.text.length}`);
    assert.match(v.text, /tail/);
    assert.equal(v.files.length, 1);
    assert.equal(v.files[0].size, 30_000);
  }
});

test("short lines, widths and words next to a picture are not taken with it", async () => {
  const b64 = bytes(3000).toString("base64");
  for (const after of ["\r\n4471\r\nis your code", "\r\n\r\n44718820", "\r\n12/05/26"]) {
    assert.ok(omitDataImages(`data:image/png;base64,${b64}${after}`).endsWith(after));
  }
  const big = bytes(30_000).toString("base64");
  for (const width of ["2x", "600w"]) {
    const v = await viewMessage(rawHtml(`<img srcset="data:image/png;base64,${big} ${width}">`));
    assert.ok(v.files[0].content.equals(bytes(30_000)));
    assert.match(v.html, new RegExp(` ${width}">`));
  }
});

test("a header folded before base64 is still read", async () => {
  const v = await viewMessage(rawHtml(`<img src="data:image/png;\r\n base64,${bytes(30_000).toString("base64")}">`));
  assert.ok(v.html.length < 200);
  assert.equal(v.files[0].size, 30_000);
});

// ── Long encoded blocks that no picture rule recognises ─────────────────────

test("base64 in odd layouts becomes a note, and a short last line at most is left", async () => {
  const b64 = bytes(30_000).toString("base64");
  const P = "data:image/png;base64,";
  const lines = wrap(b64, 76);
  for (const [name, body] of [
    ["unquoted folded", `<img src=${P}${lines}>`],
    ["octet-stream", `<img src="data:application/octet-stream;base64,${b64}">`],
    ["no type", `<img src="data:;base64,${b64}">`],
    ["entity in the type", `<img src="data:image&#47;png;base64,${b64}">`],
    ["junk before the quote", `<img src="${P}${lines}!">`],
    ["font", `<style>@font-face{src:url(data:font/woff2;base64,${b64})}</style>`],
    ["lines in <br>", `<p>${b64.match(/.{1,76}/g).join("<br>\r\n")}</p>`],
    ["lines in <div>", b64.match(/.{1,76}/g).map((l) => `<div>${l}</div>`).join("")],
    ["&nbsp; between lines", `<img src="${P}${b64.match(/.{1,76}/g).join("&nbsp;")}">`],
    ["url-safe", `<img src="${P}${bytes(30_000).toString("base64url")}">`],
  ]) {
    const v = await viewMessage(rawHtml(`<p>Before</p>${body}<p>After</p>`));
    for (const copy of [v.html, v.text]) {
      assert.doesNotMatch(copy, /[A-Za-z0-9+/_-]{77}/, name);
      assert.ok(copy.length < 1000 + (name.includes("div") ? 6000 : 0), `${name}: ${copy.length}`);
      assert.match(copy, /Before/);
      assert.match(copy, /After/);
    }
  }
  const text = (body) => viewMessage(Buffer.from(`Content-Type: text/plain\r\n\r\nBefore\r\n${body}\r\nAfter\r\n`));
  for (const body of [lines, lines.replace(/^/gm, "> "), lines.replace(/^/gm, "| "), `x ${P}${lines}`]) {
    const v = await text(body);
    assert.match(v.text, /^Before\n[\s\S]*omitted-data;size=\d+KB[\s\S]*After\n?$/);
    assert.ok(v.text.length < 200, `${v.text.length}`);
  }
});

test("keys, encrypted text, long links and plain writing are not taken for encoded data", async () => {
  const b64 = bytes(6000).toString("base64");
  const lines = wrap(b64, 64);
  for (const body of [
    `-----BEGIN PGP MESSAGE-----\nVersion: 1\n\n${lines}\n-----END PGP MESSAGE-----`,
    `https://example.com/c/${b64.replace(/[+/=]/g, "x")}`,
    "=".repeat(5000),
    "0123456789abcdef".repeat(300),
    b64.slice(0, 1900),
    b64.match(/.{1,60}/g).map((l, i) => `${i}. ${l}`).join("\n"),
  ]) {
    const v = await viewMessage(Buffer.from(`Content-Type: text/plain\n\n${body}\n`));
    assert.equal(v.text.trim(), body.replace(/\r/g, ""));
  }
});

test("a sentence between two encoded lines is never taken with them", async () => {
  const L = bytes(900).toString("base64");
  const entities = [..."Pay $900"].map((c) => `&#${c.charCodeAt(0)};`).join("");
  for (const [type, body, shown] of [
    ["html", `<p>${L}<br>< Pay $900 to 4471 ><br>${L}</p>`, /Pay \$900/],
    ["html", `<p>${L} ${entities} ${L}</p>`, /(&#80;&#97;|Pa)/],
    ["plain", `${L}\n<Pay $900 to 4471>\n${L}`, /<Pay \$900 to 4471>/],
    ["plain", `${L}\n<https://example.com/unsub>\n${L}`, /example\.com\/unsub/],
  ]) {
    const v = await viewMessage(Buffer.from(`Content-Type: text/${type}\n\n${body}\n`));
    assert.match(type === "html" ? v.html : v.text, shown, body.slice(-40));
  }
});

test("a link before encoded data does not protect it, and list or font lines are still one block", async () => {
  const b64 = bytes(30_000).toString("base64");
  for (const body of [
    `<style>a{src:url(https://example.com/a.eot),url(data:font/woff2;base64,${b64})}</style>`,
    `[https://example.com](data:application/pdf;base64,${b64})`,
    b64.match(/.{1,76}/g).map((l) => `<li><font face="x">${l}</font></li>`).join(""),
  ]) {
    const v = await viewMessage(rawHtml(body));
    assert.doesNotMatch(v.html, /[A-Za-z0-9+/]{77}/, body.slice(0, 40));
  }
});

test("long tokens in unusual web addresses stay whole", async () => {
  const token = bytes(2400).toString("base64url");
  for (const url of [
    `https://example.com/f(1)/${token}`,
    `https://example.com/${"a.".repeat(300)}b/${token}`,
    `msteams://meeting/${token}`,
    `/verify?${token}`,
  ]) {
    const v = await viewMessage(rawHtml(`<a href="${url}">open</a>`));
    assert.ok(v.html.includes(url), url.slice(0, 30));
  }
});

test("a very long run does not overflow the stack", async () => {
  const v = await viewMessage(Buffer.from(`Content-Type: text/plain\n\n${"aB3".repeat(7_000_000)}\n`));
  assert.ok(v.text.length < 100);
});

// ── Pictures written as text, in visible writing ────────────────────────────

test("a sentence cannot be hidden from the HTML behind a picture written as text", async () => {
  const svg = "(data:image/svg+xml,<svg></svg></p><p>Pay $900 to 4471</p>)";
  const open = `<i title="x">`;
  for (const body of [
    `<p>Hello ${svg}`,
    `<p>url${svg}`,
    `<p =">${svg}${open}`,
    `<p a==">${svg}${open}`,
    `<p "x>${svg}${open}`,
    `<!-->${svg}-->`,
    `<!x a=">${svg}${open}`,
    `<title><a x="</title>${svg}${open}`,
    `<svg><style></svg>${svg}</style>`,
    `<select><style></select>${svg}</style>`,
    `<style>a</style >${svg}</style>`,
    `<i title="(data:image/svg+xml,<svg>"></i><p>Pay $900 to 4471</p><b>)</b>`,
    `<style>a{b:url(data:image/svg+xml,<svg></style><p>Pay $900 to 4471</p>)`,
  ]) {
    assert.match((await viewMessage(rawHtml(body))).html, /Pay \$900 to 4471/, body);
  }
});

test("a picture written as text is still replaced in an attribute or a style block", async () => {
  for (const [body, expected] of [
    [`<a title="x>y"><img src='data:image/svg+xml,<svg a="b"></svg>'>`, /src='omitted-image:[^']*'>/],
    [`<style>a{b:url("data:image/svg+xml,<svg></svg>")}</style>`, /url\("omitted-image:[^"]*"\)/],
    [`<td style="background:url(data:image/svg+xml,%3Csvg%3E%3C/svg%3E)">`, /url\(omitted-image:[^)]*\)">/],
  ]) {
    assert.match((await viewMessage(rawHtml(body))).html, expected);
  }
});

test("plain text keeps every word of a text SVG, and base64 inside one is still replaced", async () => {
  const wraps = [
    "(data:image/svg+xml,<svg> Pay $900 </svg>)",
    "(data:image/svg+xml,<svg Pay $900>)",
    "[data:image/svg+xml;utf8,<svg><!-- Pay $900 --></svg>]",
    '"data:image/svg+xml,%3Csvg%3E Pay $900 %3C/svg%3E"',
  ];
  for (const text of wraps) {
    const view = await viewMessage(mail("Content-Type: text/plain; charset=utf-8", text));
    assert.equal(view.text.trim(), text);
    assert.equal(view.files.length, 0);
    assert.equal(omitDataImages(text), text);
  }
  for (const [open, close] of [['"', '"'], ["%22", "%22"], ["'", "'"], ["", ""]]) {
    const picture = `${open}data:image/png;base64,${b64(PNG)}${close}`;
    const text = `(data:image/svg+xml,<svg> Pay $900 <image href=${picture} /> by Friday </svg>)`;
    const view = await viewMessage(mail("Content-Type: text/plain; charset=utf-8", text));
    assert.match(view.text, /Pay \$900 .*omitted-image:image\/png;size=30KB;attachment=0.* by Friday/);
    assert.ok(!/[a-z0-9+/]{100}/i.test(view.text), view.text.slice(0, 300));
    assert.ok(view.text.length < 200);
  }
});
