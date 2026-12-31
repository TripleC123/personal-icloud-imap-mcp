// Text and HTML taken from someone else's mail, made safe to send on in a reply
// or forward. The sender wrote it, so nothing here may trust its shape.

import { Worker } from "node:worker_threads";

const MAX_MARKUP = 1_000_000;
const TIME_LIMIT_MS = 5_000;

// Crafted HTML can keep a parser busy for minutes or blow its stack, and no
// check on the input catches every way of doing it. So the work runs on its own
// thread, which is stopped when it takes too long.
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const { job, html } = workerData;
  if (job === "clean") {
    const DOMPurify = require("isomorphic-dompurify");
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["style", "form", "input", "button", "select", "textarea", "option", "dialog", "audio", "video"],
    });
  }
  const { simpleParser } = require("mailparser");
  const body = Buffer.from(html, "utf8").toString("base64").replace(/.{76}/g, "$&\\r\\n");
  const parsed = await simpleParser("Content-Type: text/html; charset=utf-8\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n" + body);
  return parsed.text || "";
})().then((out) => parentPort.postMessage(out));
`;

// One thread at a time: several slow ones together could use up the memory.
let queue: Promise<unknown> = Promise.resolve();

/** The result, or null if the HTML is too large, too slow or breaks the parser. */
function inWorker(job: "clean" | "text", html: string): Promise<string | null> {
  if (html.replace(/data:[^"'\s>)]*/gi, "").length > MAX_MARKUP) return Promise.resolve(null);
  const result = queue.then(() => runWorker(job, html));
  queue = result.catch(() => {});
  return result;
}

function runWorker(job: "clean" | "text", html: string): Promise<string | null> {
  return new Promise((resolve) => {
    const worker = new Worker(WORKER, {
      eval: true,
      workerData: { job, html },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const done = (result: string | null) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => done(null), TIME_LIMIT_MS);
    worker.once("message", done);
    worker.once("error", (err) => {
      console.error("quoting failed:", err);
      done(null);
    });
    worker.once("exit", () => done(null));
  });
}

/** The original's HTML without scripts, forms or styles, or null if it could not be cleaned. */
export function cleanQuotedHtml(html: string): Promise<string | null> {
  return inWorker("clean", html);
}

const UNQUOTABLE = "[The original message could not be converted to text.]";

/** The original as plain text, also for mail that only carries HTML. */
export async function originalText(text: string | null | undefined, html: string | null | undefined): Promise<string> {
  if (text?.trim()) return text;
  if (!html) return "";
  const converted = await inWorker("text", html);
  return converted?.trim() ? converted : UNQUOTABLE;
}
