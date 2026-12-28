import type { OutgoingAttachment } from "@/lib/smtp";
import { cleanFilename, requireUpload } from "@/lib/uploads";

/** One entry of a tool call's `attachments` (see attachmentSchema). */
export interface AttachmentArg {
  filename?: string;
  upload_id?: string;
  content_base64?: string;
  content_type?: string;
  content_id?: string;
  is_inline?: boolean;
}

/** Turn a tool call's attachments into what smtp.ts sends. */
export function toOutgoing(
  userId: string,
  list: AttachmentArg[] | undefined,
): OutgoingAttachment[] | undefined {
  if (!list?.length) return undefined;
  return list.map((a): OutgoingAttachment => {
    const common = { contentId: a.content_id, isInline: a.is_inline };
    if (a.upload_id && !a.content_base64) {
      const f = requireUpload(userId, a.upload_id);
      return {
        ...common,
        filename: a.filename ? cleanFilename(a.filename) : f.filename,
        content: f.content,
        contentType: a.content_type ?? f.contentType,
      };
    }
    if (a.content_base64 && !a.upload_id) {
      if (!a.filename) throw new Error("attachments: filename is required with content_base64");
      return {
        ...common,
        filename: a.filename,
        contentBase64: a.content_base64,
        contentType: a.content_type,
      };
    }
    throw new Error("attachments: give each file exactly one of upload_id or content_base64");
  });
}
