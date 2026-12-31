// Text and HTML taken from someone else's mail, made safe to send on in a reply
// or forward. The sender wrote it, so nothing here may trust its shape.

import { Worker } from "node:worker_threads";

const MAX_MARKUP = 1_000_000;
const TIME_LIMIT_MS = 5_000;
const HURRIED_LIMIT_MS = 1_000;
const KEEP_IDLE_MS = 10_000;

// Crafted HTML can keep a parser busy for minutes or blow its stack, and no
// check on the input catches every way of doing it. So the work runs on its own
// thread, which is stopped when it takes too long.
//
// Pictures side by side become one enormous word, which the converter cuts up
// again and again. With a space before each it is fast. Done only for mail with
// very many, so the text of ordinary mail stays exactly as it was.
//
// A short body can also give text thousands of times its size, which would then
// stall the main thread. Text that long is not an email's, and counts as failed.
const WORKER = `
const { parentPort } = require("node:worker_threads");
const spaced = (html) => ((html.match(/<img/gi) || []).length > 500 ? html.replace(/<img/gi, " $&") : html);
let simpleParser;
function loadParser() {
  if (simpleParser) return;
  const mailparser = require("mailparser");
  simpleParser = mailparser.simpleParser;
  const proto = mailparser.MailParser.prototype;
  const getTextContent = proto.getTextContent;
  proto.getTextContent = function () {
    const visit = (node) => {
      if (node.contentType === "text/html" && node.textContent) node.textContent = spaced(node.textContent);
      node.children.forEach(visit);
    };
    if (this.tree) visit(this.tree);
    return getTextContent.call(this);
  };
}
async function run({ job, input }) {
  if (job === "clean") {
    const DOMPurify = require("isomorphic-dompurify");
    return DOMPurify.sanitize(input, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["style", "form", "input", "button", "select", "textarea", "option", "dialog", "audio", "video"],
    });
  }
  loadParser();
  let source = job === "mail" ? Buffer.from(input) : null;
  if (!source) {
    const body = Buffer.from(input, "utf8").toString("base64").replace(/.{76}/g, "$&\\r\\n");
    source = Buffer.from("Content-Type: text/html; charset=utf-8\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n" + body);
  }
  // keepCidLinks: the pictures would only be written into HTML that is thrown away.
  const { text = "" } = await simpleParser(source, { keepCidLinks: true });
  return text.length > 1e6 + 4 * source.length ? null : text;
}
parentPort.on("message", (task) => run(task).then((out) => parentPort.postMessage(out)));
`;

type Job =
  | { job: "clean" | "text"; input: string }
  /** The text of a whole message, given as its source. */
  | { job: "mail"; input: Buffer };

// One thread at a time: several slow ones together could use up the memory.
let queue: Promise<unknown> = Promise.resolve();
// Kept for a moment after converting, so a thread of messages does not start one each.
let idle: { worker: Worker; drop: () => void; timer: NodeJS.Timeout } | null = null;

/** The result, or null if it takes too long or breaks the parser. */
function inWorker(task: Job, limit = TIME_LIMIT_MS): Promise<string | null> {
  const result = queue.then(() => runWorker(task, limit));
  queue = result.catch(() => {});
  return result;
}

function takeWorker(): Worker {
  if (!idle) return new Worker(WORKER, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 256 } });
  const { worker, drop, timer } = idle;
  idle = null;
  clearTimeout(timer);
  worker.off("error", drop).off("exit", drop).ref();
  return worker;
}

function keepWorker(worker: Worker) {
  const drop = () => {
    if (idle?.worker !== worker) return;
    clearTimeout(idle.timer);
    idle = null;
    void worker.terminate();
  };
  worker.once("error", drop).once("exit", drop).unref();
  idle = { worker, drop, timer: setTimeout(drop, KEEP_IDLE_MS).unref() };
}

function runWorker(task: Job, limit: number): Promise<string | null> {
  return new Promise((resolve) => {
    const worker = takeWorker();
    const done = (result: string | null, keep: boolean) => {
      clearTimeout(timer);
      worker.off("message", onMessage).off("exit", onExit);
      // Cleaning builds a whole browser page, so that always gets a fresh thread.
      if (keep && task.job !== "clean") {
        worker.off("error", onError);
        keepWorker(worker);
      } else void worker.terminate();
      resolve(result);
    };
    const onMessage = (result: string | null) => done(result, true);
    const onExit = () => done(null, false);
    const onError = (err: Error) => {
      console.error("reading mail text failed:", err);
      done(null, false);
    };
    const timer = setTimeout(onExit, limit);
    worker.once("message", onMessage).once("exit", onExit).on("error", onError);
    worker.postMessage(task);
  });
}

// Quoting refuses HTML that is this long without its pictures.
const tooLong = (html: string) => html.replace(/data:[^"'\s>)]*/gi, "").length > MAX_MARKUP;

/** The text of a whole message, its HTML parts converted, or null if that could not be done. */
export function mailText(source: Buffer, hurry = false): Promise<string | null> {
  return inWorker({ job: "mail", input: source }, hurry ? HURRIED_LIMIT_MS : TIME_LIMIT_MS);
}

/** The original's HTML without scripts, forms or styles, or null if it could not be cleaned. */
export async function cleanQuotedHtml(html: string): Promise<string | null> {
  return tooLong(html) ? null : inWorker({ job: "clean", input: html });
}

export const UNQUOTABLE = "[The original message could not be converted to text.]";

/** The original as plain text, also for mail that only carries HTML. */
export async function originalText(text: string | null | undefined, html: string | null | undefined): Promise<string> {
  if (text?.trim()) return text;
  if (!html) return "";
  const converted = tooLong(html) ? null : await inWorker({ job: "text", input: html });
  return converted?.trim() ? converted : UNQUOTABLE;
}
