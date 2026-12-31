// Every message from the mailbox is parsed here, never with simpleParser directly.

import { simpleParser, type ParsedMail } from "mailparser";
import { mailText } from "./quote";

// Turning HTML into text can take minutes and give thousands of times its size
// (nested quotes, wide tables, pictures side by side). Only mail too small for
// that is converted here; the rest goes to the worker thread, which is stopped
// when it takes too long.
const CONVERT_HERE_BYTES = 4096;

export interface ParseOptions {
  /** Leave cid: links in the HTML instead of writing the pictures into it. */
  keepCidLinks?: boolean;
  /** False when the caller has no use for the text of an HTML part. */
  text?: boolean;
  /** Give up on a slow conversion sooner. */
  hurry?: boolean;
}

/** `textCutOff`: the HTML could not be turned into text, so only `html` is complete. */
export type Mail = ParsedMail & { textCutOff?: boolean };

export async function parseMail(source: Buffer, { keepCidLinks, text = true, hurry }: ParseOptions = {}): Promise<Mail> {
  if (source.length <= CONVERT_HERE_BYTES) return simpleParser(source, { keepCidLinks });
  // With a limit of 0 nothing is converted, and the error says that something should have been.
  const parsed: Mail = await simpleParser(source, { keepCidLinks, maxHtmlLengthToParse: 0 });
  if (!parsed.textConversionError) return parsed;
  delete parsed.textConversionError;
  delete parsed.textAsHtml;
  // What is there now lacks the HTML parts, so it must not pass for the whole text.
  delete parsed.text;
  if (!text) return parsed;
  const converted = await mailText(source, hurry);
  if (converted === null) parsed.textCutOff = true;
  else parsed.text = converted;
  return parsed;
}
