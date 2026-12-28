import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signed, short-lived permission to upload ONE specific file.
 *
 * The token carries the file's SHA-256, so whoever holds the link can only
 * deliver the exact bytes the signed-in MCP client announced. It gives no
 * access to mail, accounts or other uploads.
 */

export const UPLOAD_LINK_TTL_SECONDS = 10 * 60;

export interface UploadTokenPayload {
  uploadId: string;
  userId: string;
  filename: string;
  contentType?: string;
  sha256: string; // lowercase hex
  exp: number; // unix seconds
}

function keyMaterial(): Buffer {
  // Own HMAC key, derived from MCP_MASTER_KEY under its own label, so an
  // attachment download token can never pass as an upload token.
  const raw = process.env.MCP_MASTER_KEY;
  if (!raw) throw new Error("MCP_MASTER_KEY is not set");
  return createHmac("sha256", Buffer.from(raw, "base64")).update("upload-url-v1").digest();
}

export function signUploadToken(
  payload: Omit<UploadTokenPayload, "exp">,
  ttlSeconds: number = UPLOAD_LINK_TTL_SECONDS,
): string {
  const full: UploadTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const body = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const sig = createHmac("sha256", keyMaterial()).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyUploadToken(token: string): UploadTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = createHmac("sha256", keyMaterial()).update(parts[0]).digest();
  const provided = Buffer.from(parts[1], "base64url");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;

  let p: UploadTokenPayload;
  try {
    p = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    typeof p?.uploadId !== "string" ||
    typeof p.userId !== "string" ||
    typeof p.filename !== "string" ||
    typeof p.sha256 !== "string" ||
    typeof p.exp !== "number" ||
    (p.contentType !== undefined && typeof p.contentType !== "string")
  ) {
    return null;
  }
  if (p.exp < Math.floor(Date.now() / 1000)) return null;
  return p;
}
