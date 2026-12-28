import { verifyUploadToken } from "@/lib/auth/uploadToken";
import {
  beginUpload,
  MAX_UPLOAD_BYTES,
  readCapped,
  saveUpload,
  tooLarge,
  UploadError,
} from "@/lib/uploads";

/**
 * Takes one file for a later email. Access is by the signed token alone (see
 * uploadToken.ts), made by the create_upload_link MCP tool.
 *
 *   GET   a small page with a file picker
 *   POST  the picker's form (multipart, field "file")
 *   PUT   the raw bytes, e.g. curl -T file URL
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ token: string }> };

/** Room for the multipart wrapping around the file. */
const FORM_OVERHEAD = 16 * 1024;

const SECURITY_HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
};

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(status: number, title: string, inner: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><style>body{font:16px system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem}</style></head><body><h1>${esc(title)}</h1>${inner}</body></html>`;
  return new Response(html, {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": "application/json" },
  });
}

const BAD_LINK = "This upload link is not valid or has expired.";

export async function GET(_req: Request, ctx: Ctx): Promise<Response> {
  const p = verifyUploadToken((await ctx.params).token);
  if (!p) return page(403, "Link expired", `<p>${BAD_LINK}</p>`);
  return page(
    200,
    "Attach a file",
    `<p>Expected file: <strong>${esc(p.filename)}</strong></p>
<form method="post" enctype="multipart/form-data">
<p><label>File <input type="file" name="file" required></label></p>
<p><button type="submit">Upload</button></p>
</form>`,
  );
}

async function receive(
  req: Request,
  ctx: Ctx,
  extract: (raw: Buffer) => Promise<Buffer>,
  limit: number,
): Promise<{ filename: string; size: number; sha256: string }> {
  // Check the link before touching the body.
  const p = verifyUploadToken((await ctx.params).token);
  if (!p) throw new UploadError(403, BAD_LINK);
  if (Number(req.headers.get("content-length") ?? 0) > limit) {
    throw new UploadError(413, tooLarge());
  }
  const done = beginUpload(p.uploadId);
  try {
    const content = await extract(await readCapped(req.body, limit));
    const saved = saveUpload({
      uploadId: p.uploadId,
      userId: p.userId,
      filename: p.filename,
      contentType: p.contentType,
      sha256: p.sha256,
      content,
    });
    return { filename: saved.filename, size: saved.content.length, sha256: saved.sha256 };
  } finally {
    done();
  }
}

function failure(e: unknown): { status: number; message: string } {
  if (e instanceof UploadError) return { status: e.status, message: e.message };
  console.error("upload failed", e instanceof Error ? e.message : String(e));
  return { status: 500, message: "The upload failed." };
}

export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const type = req.headers.get("content-type") ?? "";
  try {
    const r = await receive(
      req,
      ctx,
      async (raw) => {
        let file: unknown;
        try {
          const form = await new Response(new Uint8Array(raw), {
            headers: { "content-type": type },
          }).formData();
          file = form.get("file");
        } catch {
          throw new UploadError(400, "The upload form could not be read.");
        }
        if (!(file instanceof Blob)) throw new UploadError(400, "No file was chosen.");
        return Buffer.from(await file.arrayBuffer());
      },
      MAX_UPLOAD_BYTES + FORM_OVERHEAD,
    );
    return page(
      200,
      "File received",
      `<p><strong>${esc(r.filename)}</strong>, ${r.size} bytes. It arrived intact and is ready to attach.</p>`,
    );
  } catch (e) {
    const f = failure(e);
    return page(f.status, "Upload failed", `<p>${esc(f.message)}</p>`);
  }
}

export async function PUT(req: Request, ctx: Ctx): Promise<Response> {
  try {
    return json(200, { received: true, ...(await receive(req, ctx, async (raw) => raw, MAX_UPLOAD_BYTES)) });
  } catch (e) {
    const f = failure(e);
    return json(f.status, { received: false, error: f.message });
  }
}
