import { createHash, randomBytes } from "node:crypto";

/**
 * Files waiting to be attached to an email. Held in memory only: never on
 * disk or in the database, gone after UPLOAD_TTL_MS, on a restart, or when
 * the host puts the app to sleep. A lost file is simply uploaded again.
 */

/** The largest file that still fits iCloud's 20 MB message once encoded. */
export const MAX_UPLOAD_BYTES = 14 * 1024 * 1024;
export const UPLOAD_TTL_MS = 30 * 60 * 1000;
/** Per user; the oldest file makes room. Always above one full email. */
const MAX_USER_BYTES = 30 * 1024 * 1024;
/** All users together; past this new uploads wait. */
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;
/** Uploads being received at the same moment. */
const MAX_RECEIVING = 2;

export interface StoredUpload {
  uploadId: string;
  userId: string;
  filename: string;
  contentType?: string;
  sha256: string;
  content: Buffer;
  expiresAt: number; // ms
}

interface Store {
  files: Map<string, StoredUpload>;
  receiving: Set<string>;
  timer?: ReturnType<typeof setInterval>;
}

// On globalThis because Next may load this module once per route, and the
// upload route and the MCP route must see the same files.
const g = globalThis as unknown as { __mailUploads?: Store };
const store: Store = (g.__mailUploads ??= { files: new Map(), receiving: new Set() });

/** An error whose text is safe to show, with the HTTP status for the route. */
export class UploadError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sweep(now = Date.now()): void {
  for (const [id, f] of store.files) if (f.expiresAt <= now) store.files.delete(id);
  if (store.files.size === 0 && store.timer) {
    clearInterval(store.timer);
    store.timer = undefined;
  }
}

function bytesHeld(userId?: string): number {
  let n = 0;
  for (const f of store.files.values()) {
    if (userId === undefined || f.userId === userId) n += f.content.length;
  }
  return n;
}

export function newUploadId(): string {
  return randomBytes(18).toString("base64url");
}

/** File name only: no folders, quotes, control or text-direction characters. */
export function cleanFilename(name: string): string {
  const last = name.split(/[\\/]/).pop() ?? "";
  const safe = last.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069"<>]/g, "").trim();
  return safe === "" || safe === "." || safe === ".." ? "attachment" : safe;
}

/** Reserve the link before reading its body. Call the result when done. */
export function beginUpload(uploadId: string): () => void {
  sweep();
  if (store.files.has(uploadId)) throw new UploadError(409, "This link was already used.");
  if (store.receiving.has(uploadId)) throw new UploadError(409, "This link is being used right now.");
  if (store.receiving.size >= MAX_RECEIVING) {
    throw new UploadError(503, "Too many uploads at once. Try again in a minute.");
  }
  store.receiving.add(uploadId);
  return () => void store.receiving.delete(uploadId);
}

export function saveUpload(f: Omit<StoredUpload, "expiresAt">): StoredUpload {
  sweep();
  if (f.content.length === 0) throw new UploadError(400, "The file is empty.");
  if (f.content.length > MAX_UPLOAD_BYTES) throw new UploadError(413, tooLarge());
  const got = createHash("sha256").update(f.content).digest("hex");
  if (got !== f.sha256) {
    throw new UploadError(422, "This is not the file the link was made for (its SHA-256 differs).");
  }
  if (store.files.has(f.uploadId)) throw new UploadError(409, "This link was already used.");

  // Map keeps insertion order, so this walks the user's oldest files first.
  const evict: string[] = [];
  let mine = bytesHeld(f.userId) + f.content.length;
  let total = bytesHeld() + f.content.length;
  for (const [id, old] of store.files) {
    if (mine <= MAX_USER_BYTES) break;
    if (old.userId !== f.userId) continue;
    evict.push(id);
    mine -= old.content.length;
    total -= old.content.length;
  }
  if (total > MAX_TOTAL_BYTES) {
    throw new UploadError(503, "The server is holding too many files. Try again later.");
  }
  for (const id of evict) store.files.delete(id);
  const saved: StoredUpload = { ...f, expiresAt: Date.now() + UPLOAD_TTL_MS };
  store.files.set(f.uploadId, saved);
  if (!store.timer) {
    store.timer = setInterval(() => sweep(), 60_000);
    store.timer.unref?.();
  }
  return saved;
}

/** The user's own upload, or an error that says what to do. */
export function requireUpload(userId: string, uploadId: string): StoredUpload {
  sweep();
  const f = store.files.get(uploadId);
  if (!f || f.userId !== userId) {
    throw new Error(
      `Nothing was sent or saved: no file is waiting under upload_id ${uploadId}. It was never uploaded, it expired (files are kept ${UPLOAD_TTL_MS / 60000} minutes) or the server restarted. Call create_upload_link again and upload the file again.`,
    );
  }
  return f;
}

export function tooLarge(): string {
  return `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`;
}

/**
 * Read a request body, stopping as soon as it passes the limit, when nothing
 * arrives for idleMs, or after totalMs.
 */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  idleMs = 30_000,
  totalMs = 5 * 60_000,
): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const stop = () => {
    timedOut = true;
    reader.cancel().catch(() => {});
  };
  let idle = setTimeout(stop, idleMs);
  const total = setTimeout(stop, totalMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) throw new UploadError(408, "The upload took too long.");
      if (done) break;
      clearTimeout(idle);
      idle = setTimeout(stop, idleMs);
      size += value.byteLength;
      if (size > limit) {
        reader.cancel().catch(() => {});
        throw new UploadError(413, tooLarge());
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
  }
  return Buffer.concat(chunks, size);
}
