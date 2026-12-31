import { ImapFlow, type FetchMessageObject, type ListResponse, type SearchObject } from "imapflow";
import type { ParsedMail } from "mailparser";
import { differentReplyTo } from "./reply";
import { decrypt } from "@/lib/crypto";
import { viewMessage } from "@/lib/inline-images";
import { parseMail } from "@/lib/parse-mail";
import { assertKnownHost } from "@/lib/known-hosts";
import type { MailAccount } from "@/lib/db/schema";

export type AccountLike = Pick<
  MailAccount,
  "imapHost" | "imapPort" | "imapSecure" | "imapUser" | "imapPasswordEnc"
>;

function buildClient(acc: AccountLike): ImapFlow {
  assertKnownHost("imap", acc.imapHost);
  return new ImapFlow({
    host: acc.imapHost,
    port: acc.imapPort,
    secure: acc.imapSecure,
    // Without implicit TLS, never sign in unless STARTTLS succeeds.
    doSTARTTLS: acc.imapSecure ? undefined : true,
    auth: {
      user: acc.imapUser,
      pass: decrypt(acc.imapPasswordEnc),
    },
    logger: false,
  });
}

export async function withImap<T>(
  acc: AccountLike,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const client = buildClient(acc);
  // Without a listener, a late socket timeout crashes the process.
  client.on("error", (err: unknown) => {
    console.error("IMAP client error:", err);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    try {
      await client.logout();
    } catch {
      /* ignore */
    }
  }
}

export async function testImapConnection(acc: AccountLike): Promise<void> {
  await withImap(acc, async (client) => {
    await client.noop();
  });
}

export async function listFolders(acc: AccountLike): Promise<
  Array<{ path: string; name: string; specialUse?: string | null; subscribed?: boolean }>
> {
  return withImap(acc, async (client) => {
    const raw: ListResponse[] = await client.list();
    // One folder per kind, the same one the send, draft and delete tools use,
    // so a look-alike such as "Sent Items" is never labelled as Sent.
    const chosen = new Map<string, string>();
    for (const kind of Object.keys(APPLE_NAMES) as SpecialKind[]) {
      const f = pickSpecial(raw, kind, acc.imapHost);
      if (f) chosen.set(f.path, kind);
    }
    return raw.map((f) => ({
      path: f.path,
      name: f.name,
      specialUse:
        chosen.get(f.path) ??
        (f.specialUse && f.specialUse !== "\\Inbox" && (Object.keys(APPLE_NAMES) as string[]).includes(f.specialUse)
          ? null
          : f.specialUse ?? null),
      subscribed: f.subscribed,
    }));
  });
}

export interface MessageSummary {
  uid: number;
  seq: number;
  subject: string | null;
  from: string | null;
  to: string | null;
  date: string | null;
  flags: string[];
  preview?: string | null;
}

export interface ListMessagesOptions {
  folder: string;
  limit?: number;
  since?: Date;
  unreadOnly?: boolean;
}

export async function listMessages(
  acc: AccountLike,
  opts: ListMessagesOptions,
): Promise<MessageSummary[]> {
  const { folder, limit = 50, since, unreadOnly } = opts;
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const search: Record<string, unknown> = {};
      if (since) search.since = since;
      if (unreadOnly) search.seen = false;
      const uids = await client.search(search, { uid: true });
      if (!uids || uids.length === 0) return [];
      const tail = uids.slice(-limit).reverse();
      const results: MessageSummary[] = [];
      for await (const msg of client.fetch(
        { uid: tail.join(",") },
        { envelope: true, flags: true, uid: true, internalDate: true },
        { uid: true },
      )) {
        results.push(toSummary(msg));
      }
      return results;
    } finally {
      lock.release();
    }
  });
}

function toSummary(msg: FetchMessageObject): MessageSummary {
  const env = msg.envelope;
  const from = env?.from?.[0];
  const to = env?.to?.[0];
  return {
    uid: msg.uid,
    seq: msg.seq,
    subject: env?.subject ?? null,
    from: from ? `${from.name ?? ""} <${from.address ?? ""}>`.trim() : null,
    to: to ? `${to.name ?? ""} <${to.address ?? ""}>`.trim() : null,
    date: env?.date ? new Date(env.date).toISOString() : null,
    flags: msg.flags ? Array.from(msg.flags) : [],
  };
}

export interface FullMessage {
  uid: number;
  subject: string | null;
  from: string | null;
  to: string[];
  cc: string[];
  date: string | null;
  text: string | null;
  html: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  /** Only when replies are asked to go somewhere other than the sender. */
  replyTo?: string[];
  attachments: Array<{
    index: number;
    filename: string | null;
    size: number;
    contentType: string;
    contentId: string | null;
    isInline: boolean;
  }>;
}

function messageFields(
  uid: number,
  parsed: ParsedMail,
  html: string | null,
  text: string | null,
  files: Array<{
    filename?: string | null;
    size?: number;
    contentType?: string;
    contentId?: string | null;
    contentDisposition?: string;
    isInline?: boolean;
  }>,
): FullMessage {
  return {
    uid,
    subject: parsed.subject ?? null,
    from: parsed.from?.text ?? null,
    to: addrList(parsed.to),
    cc: addrList(parsed.cc),
    replyTo: differentReplyTo(parsed),
    date: parsed.date ? parsed.date.toISOString() : null,
    text,
    html,
    messageId: parsed.messageId ?? null,
    inReplyTo: parsed.inReplyTo ?? null,
    references: Array.isArray(parsed.references)
      ? parsed.references
      : parsed.references
        ? [parsed.references]
        : [],
    attachments: files.map((a, index) => ({
      index,
      filename: a.filename ?? null,
      size: a.size ?? 0,
      contentType: a.contentType ?? "application/octet-stream",
      contentId: a.contentId ?? null,
      isInline: a.isInline ?? a.contentDisposition === "inline",
    })),
  };
}

/** The message for reading: pictures in the body are replaced by short notes. */
export async function getMessageView(
  acc: AccountLike,
  folder: string,
  uid: number,
): Promise<FullMessage | null> {
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg || !msg.source) return null;
      const view = await viewMessage(msg.source);
      return messageFields(msg.uid, view.parsed, view.html, view.text, view.files);
    } finally {
      lock.release();
    }
  });
}

/** The message with its body untouched, for quoting. Do not return it from a tool. */
export async function getMessage(
  acc: AccountLike,
  folder: string,
  uid: number,
): Promise<(FullMessage & { parsed: ParsedMail }) | null> {
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const msg = await client.fetchOne(String(uid), { source: true, envelope: true }, { uid: true });
      if (!msg || !msg.source) return null;
      const parsed: ParsedMail = await parseMail(msg.source);
      const fields = messageFields(
        msg.uid,
        parsed,
        typeof parsed.html === "string" ? parsed.html : null,
        parsed.text ?? null,
        parsed.attachments ?? [],
      );
      return { ...fields, parsed };
    } finally {
      lock.release();
    }
  });
}

/**
 * Raw RFC 5322 source of a message, as stored on the server. Uses
 * BODY.PEEK[] under the hood (like getMessage), so the \Seen flag is left
 * untouched.
 */
export async function getMessageSource(
  acc: AccountLike,
  folder: string,
  uid: number,
): Promise<Buffer | null> {
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg || !msg.source) return null;
      return msg.source;
    } finally {
      lock.release();
    }
  });
}

function addrList(
  field: ParsedMail["to"] | ParsedMail["cc"] | ParsedMail["from"],
): string[] {
  if (!field) return [];
  const arr = Array.isArray(field) ? field : [field];
  return arr.map((a) => a.text).filter(Boolean);
}

export interface AttachmentContent {
  index: number;
  filename: string | null;
  contentType: string;
  size: number;
  contentId: string | null;
  isInline: boolean;
  base64: string;
}

export interface ThreadOptions {
  maxMessages?: number;
  crossFolder?: boolean;
}

export type ThreadMessage = FullMessage & { folder: string };

export interface ThreadFetchResult {
  strategy: "gmail-thrid" | "references";
  threadId?: string | null;
  messages: ThreadMessage[];
  truncated: boolean;
  /** Folders left out: the search ran out of time, or the server refused it. */
  foldersNotSearched: string[];
}

/** Stop starting new folder searches after this long, so the caller gets an answer. */
const THREAD_SEARCH_MS = 60_000;

/** Give up on a folder that has answered nothing and refused this many ids. */
const MAX_REFUSALS = 3;

/**
 * The complete <ids> in raw header values. Header search matches any part of a
 * header, so a bare "@" from a crafted mail would pull in unrelated mail. A
 * value that is nothing but one id without its brackets counts as well.
 */
export function messageIds(raw: Array<string | null | undefined>): string[] {
  return raw.flatMap((v) => {
    // eslint-disable-next-line no-control-regex
    const ids = v?.match(/<[^<>\x00-\x1f\x7f]{1,500}>/g);
    // eslint-disable-next-line no-control-regex
    return ids ?? v?.trim().match(/^[^\s<>@\x00-\x1f\x7f]{1,250}@[^\s<>@\x00-\x1f\x7f]{1,249}$/)?.map((id) => `<${id}>`) ?? [];
  });
}

const bare = (id: string) => id.replace(/^<|>$/g, "");
/** Whether an id is long enough to search for without its brackets. */
const distinct = (id: string) => id.length >= 10 && /^<[^<>@\s]+@[^<>@\s]+>$/.test(id);

/** Whether a header block names one of the ids in full. Search also finds parts of longer ids. */
function namesOneOf(ids: Set<string>, headers: Buffer | undefined): boolean {
  // Lower case throughout: the server's search ignores case too.
  const raw = headers?.toString("utf8").toLowerCase() ?? "";
  const wanted = new Set([...ids].map((id) => id.toLowerCase()));
  // Long ids are sometimes folded in the middle.
  const joined = raw.replace(/\s+/g, "");
  for (const id of wanted) if (joined.includes(id.replace(/\s+/g, ""))) return true;
  for (const m of raw.matchAll(/[^\s<>,]+/g)) if (wanted.has(`<${m[0]}>`)) return true;
  return false;
}

export async function getThread(
  acc: AccountLike,
  folder: string,
  uid: number,
  opts: ThreadOptions = {},
): Promise<ThreadFetchResult | null> {
  const max = Math.max(1, Math.min(opts.maxMessages ?? 50, 200));

  return withImap(acc, async (client) => {
    // The folders a conversation usually lives in go first, in case time runs out.
    let folders = [folder];
    if (opts.crossFolder) {
      const raw = await client.list();
      const likely = (["\\Sent", "\\Archive"] as SpecialKind[]).map(
        (kind) => pickSpecial(raw, kind, acc.imapHost)?.path,
      );
      const selectable = raw.filter((f) => !f.flags?.has("\\Noselect")).map((f) => f.path);
      folders = [...new Set([folder, "INBOX", ...likely, ...selectable])].filter(
        (f): f is string => !!f && (f === folder || selectable.includes(f)),
      );
    }

    // 1) Anchor the thread from the target message: envelope + Gmail thread id
    //    if the server supports X-GM-EXT, + parsed References from the source.
    let anchorEnv: FetchMessageObject | null = null;
    let anchorReferences: string[] = [];
    let threadId: string | null = null;
    {
      const lock = await client.getMailboxLock(folder);
      try {
        const fetched = await client.fetchOne(
          String(uid),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          { envelope: true, threadId: true, source: true } as any,
          { uid: true },
        );
        anchorEnv = fetched || null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        threadId = (anchorEnv as any)?.threadId ?? null;
        if (anchorEnv?.source) {
          const parsed = await parseMail(anchorEnv.source, { keepCidLinks: true, text: false });
          anchorReferences = Array.isArray(parsed.references)
            ? parsed.references
            : parsed.references
              ? [parsed.references]
              : [];
        }
      } finally {
        lock.release();
      }
    }
    if (!anchorEnv) return null;

    // Deduplicate messages across folders by Message-ID (preferred) or (folder,uid).
    type Entry = { folder: string; uid: number; byServer?: boolean };
    const collected = new Map<string, Entry>();
    const keyFor = (f: string, u: number) => `${f}#${u}`;
    collected.set(keyFor(folder, uid), { folder, uid, byServer: true });

    const deadline = Date.now() + THREAD_SEARCH_MS;
    const foldersNotSearched = new Set<string>();

    /**
     * Adds the UIDs found to `collected` and returns them. Null if the search was
     * refused, undefined if it could not be tried.
     */
    async function searchIn(f: string, query: SearchObject): Promise<number[] | null | undefined> {
      if (Date.now() > deadline) {
        foldersNotSearched.add(f);
        return undefined;
      }
      let lock;
      try {
        lock = await client.getMailboxLock(f);
        if (client.mailbox && client.mailbox.exists === 0) return [];
        const uids = await client.search(query, { uid: true });
        if (!uids) return null;
        for (const u of uids) {
          const key = keyFor(f, u);
          if (!collected.has(key)) collected.set(key, { folder: f, uid: u, byServer: !!query.threadId });
        }
        return uids;
      } catch {
        /* folder not accessible — carry on with the others */
        foldersNotSearched.add(f);
        return undefined;
      } finally {
        lock?.release();
      }
    }

    // 2a) Gmail fast-path: let the server group by X-GM-THRID.
    if (threadId) {
      for (const f of folders) {
        await searchIn(f, { threadId });
      }
    }

    // 2b) References-chain fallback — also runs alongside Gmail to catch edge
    //     cases where a message in the thread sits in a non-indexed label.
    const [ownId] = messageIds([anchorEnv.envelope?.messageId]);
    const [parentId] = messageIds([anchorEnv.envelope?.inReplyTo]);
    // Every later message cites the first one, so a long chain needs only its ends.
    const refs = messageIds(anchorReferences);
    const seedIds = new Set(
      [ownId, parentId, ...(refs.length > 12 ? [refs[0], ...refs.slice(-11)] : refs)].filter(Boolean),
    );

    // One search per folder covers every id. A folder that refuses it is asked
    // one by one. If the search misses the anchor's own Message-ID, the server
    // can't combine them, and every folder is asked one by one.
    const terms: SearchObject[] = [...seedIds].flatMap((id): SearchObject[] => [
      { header: { "message-id": id } },
      { header: { references: id } },
    ]);
    // Some mail carries its Message-ID without the brackets.
    terms.push(...[...seedIds].filter(distinct).map((id) => ({ header: { "message-id": bare(id) } })));
    if (ownId && distinct(ownId) && !anchorEnv.envelope?.messageId?.includes("<")) {
      terms.push({ header: { references: bare(ownId) } });
    }
    if (terms.length) {
      let combined = true;
      for (const f of folders) {
        if (combined) {
          const uids = await searchIn(f, terms.length > 1 ? { or: terms } : terms[0]);
          if (uids === undefined) continue;
          if (uids && (f !== folder || !ownId || uids.includes(uid))) continue;
          if (uids) combined = false;
        }
        const refused = new Set<string>();
        let answered = false;
        for (const t of terms) {
          const uids = await searchIn(f, t);
          if (uids === undefined) break;
          if (uids) {
            answered = true;
            continue;
          }
          foldersNotSearched.add(f);
          // One odd id can be refused; a folder that answers nothing is left.
          refused.add(bare(String(Object.values(t.header ?? {})[0])));
          if (!answered && refused.size >= MAX_REFUSALS) break;
        }
      }
    }

    // 3) Look at the headers first: leave out what only contains part of an id
    //    and second copies in other folders, then keep the anchor and the newest.
    type Found = { entry: Entry; id?: string; time: number };
    const found: Found[] = [];
    const seenIds = new Set<string>();
    for (const f of folders) {
      const entries = new Map([...collected.values()].filter((e) => e.folder === f).map((e) => [e.uid, e]));
      if (f === folder && entries.size === 1 && entries.has(uid)) {
        // Nothing to look up when only the anchor was found here.
        entries.clear();
        found.push({ entry: { folder, uid }, time: Infinity });
        if (ownId) seenIds.add(ownId);
      }
      // The anchor, then the newest: what a cut-off lookup still has to hold.
      const anchorFirst = (u: number) => Number(f === folder && u === uid);
      const uids = [...entries.keys()].sort((a, b) => anchorFirst(b) - anchorFirst(a) || b - a);
      if (!uids.length) continue;
      const lock = await client.getMailboxLock(f);
      const here: Found[] = [];
      try {
        for (let i = 0; i < uids.length; i += 500) {
          if (i && Date.now() > deadline) {
            foldersNotSearched.add(f);
            break;
          }
          const range = uidRange(uids.slice(i, i + 500));
          const query = { envelope: true, internalDate: true, headers: ["message-id", "in-reply-to", "references"] };
          for await (const msg of client.fetch(range, query, { uid: true })) {
            const entry = entries.get(msg.uid);
            if (!entry || (!entry.byServer && !namesOneOf(seedIds, msg.headers))) continue;
            const isAnchor = f === folder && msg.uid === uid;
            const time = new Date(msg.envelope?.date ?? msg.internalDate ?? 0).getTime() || 0;
            here.push({ entry, id: messageIds([msg.envelope?.messageId])[0], time: isAnchor ? Infinity : time });
          }
        }
      } finally {
        lock.release();
      }
      // The anchor first: it stays whichever copy is met first.
      here.sort((a, b) => Number(b.time === Infinity) - Number(a.time === Infinity) || a.entry.uid - b.entry.uid);
      for (const m of here) {
        if (m.id && seenIds.has(m.id)) continue;
        if (m.id) seenIds.add(m.id);
        found.push(m);
      }
    }
    const truncated = found.length > max;
    const sliced = found
      .sort((a, b) => (a.time === b.time ? 0 : b.time - a.time))
      .slice(0, max)
      .map((m) => m.entry);

    // 4) Hydrate each entry via the same IMAP connection (no per-message
    //    reconnect). We fetch source once and parse locally.
    const messages: ThreadMessage[] = [];
    let cutOff = 0;
    for (const e of sliced) {
      const lock = await client.getMailboxLock(e.folder);
      try {
        const fetched = await client.fetchOne(
          String(e.uid),
          { envelope: true, source: true },
          { uid: true },
        );
        const msg = fetched || null;
        if (!msg?.source) continue;
        // A thread full of slow messages must not add up to minutes.
        const view = await viewMessage(msg.source, cutOff >= 3);
        if (view.parsed.textCutOff) cutOff++;
        messages.push({
          folder: e.folder,
          ...messageFields(msg.uid, view.parsed, view.html, view.text, view.files),
        });
      } finally {
        lock.release();
      }
    }

    messages.sort((a, b) => {
      const da = a.date ? new Date(a.date).getTime() : 0;
      const db = b.date ? new Date(b.date).getTime() : 0;
      return da - db;
    });

    return {
      strategy: threadId ? "gmail-thrid" : "references",
      threadId,
      messages,
      truncated,
      foldersNotSearched: [...foldersNotSearched],
    };
  });
}

export async function getAttachment(
  acc: AccountLike,
  folder: string,
  uid: number,
  index: number,
): Promise<AttachmentContent | null> {
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg || !msg.source) return null;
      const att = (await viewMessage(msg.source)).files[index];
      if (!att) return null;
      const { content, ...meta } = att;
      return { index, ...meta, base64: content.toString("base64") };
    } finally {
      lock.release();
    }
  });
}

export interface SearchCriteria {
  folder: string;
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  dateFrom?: Date;
  dateTo?: Date;
  unreadOnly?: boolean;
  limit?: number;
}

export async function searchMessages(
  acc: AccountLike,
  crit: SearchCriteria,
): Promise<MessageSummary[]> {
  const { folder, limit = 50 } = crit;
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const query: Record<string, unknown> = {};
      if (crit.from) query.from = crit.from;
      if (crit.to) query.to = crit.to;
      if (crit.subject) query.subject = crit.subject;
      if (crit.body) query.body = crit.body;
      if (crit.dateFrom) query.since = crit.dateFrom;
      if (crit.dateTo) query.before = crit.dateTo;
      if (crit.unreadOnly) query.seen = false;
      const uids = await client.search(query, { uid: true });
      if (!uids || uids.length === 0) return [];
      const tail = uids.slice(-limit).reverse();
      const results: MessageSummary[] = [];
      for await (const msg of client.fetch(
        { uid: tail.join(",") },
        { envelope: true, flags: true, uid: true },
        { uid: true },
      )) {
        results.push(toSummary(msg));
      }
      return results;
    } finally {
      lock.release();
    }
  });
}

function uidRange(uids: number[]): string {
  if (!uids.length) throw new Error("uids is empty");
  return uids.join(",");
}

export interface FlagMutationResult {
  uids: number[];
  added: string[];
  removed: string[];
}

export async function setMessageFlags(
  acc: AccountLike,
  folder: string,
  uids: number[],
  opts: { add?: string[]; remove?: string[] },
): Promise<FlagMutationResult> {
  // A later cleanup by any mail app erases what carries this flag.
  if (opts.add?.some((f) => f.toLowerCase() === "\\deleted")) {
    throw new Error("the \\Deleted flag is not allowed: use delete_messages, which moves mail to Trash");
  }
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const range = uidRange(uids);
      if (opts.add?.length) {
        await client.messageFlagsAdd(range, opts.add, { uid: true });
      }
      if (opts.remove?.length) {
        await client.messageFlagsRemove(range, opts.remove, { uid: true });
      }
      return { uids, added: opts.add ?? [], removed: opts.remove ?? [] };
    } finally {
      lock.release();
    }
  });
}

export interface MoveResult {
  moved: number;
  sourceUids: number[];
  destination: string;
}

// Without the MOVE extension, imapflow's messageMove copies, ignores a failed
// copy and erases the originals anyway, so the steps are done here instead.
async function safeMove(client: ImapFlow, range: string, to: string): Promise<void> {
  const refused = "not moved: the mail server refused. Check the folder name and space left.";
  if (client.capabilities.has("MOVE")) {
    if (!(await client.messageMove(range, to, { uid: true }))) throw new Error(refused);
    return;
  }
  // Without UIDPLUS an expunge would also erase other mail flagged \Deleted.
  if (!client.capabilities.has("UIDPLUS")) {
    throw new Error("not moved: this mail server cannot move mail without risking other mail");
  }
  if (!(await client.messageCopy(range, to, { uid: true }))) throw new Error(refused);
  if (!(await client.messageDelete(range, { uid: true }))) {
    throw new Error("copied, but the originals could not be removed");
  }
}

export async function moveMessages(
  acc: AccountLike,
  fromFolder: string,
  uids: number[],
  toFolder: string,
): Promise<MoveResult> {
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(fromFolder);
    try {
      await safeMove(client, uidRange(uids), toFolder);
      return { moved: uids.length, sourceUids: uids, destination: toFolder };
    } finally {
      lock.release();
    }
  });
}

export async function copyMessages(
  acc: AccountLike,
  fromFolder: string,
  uids: number[],
  toFolder: string,
): Promise<MoveResult> {
  return withImap(acc, async (client) => {
    const lock = await client.getMailboxLock(fromFolder);
    try {
      const range = uidRange(uids);
      if (!(await client.messageCopy(range, toFolder, { uid: true }))) {
        throw new Error("not copied: the mail server refused. Check the folder name.");
      }
      return { moved: uids.length, sourceUids: uids, destination: toFolder };
    } finally {
      lock.release();
    }
  });
}

// Pick the special mailbox the user's mail app shows. iCloud accounts can hold
// Apple's own folders ("Sent Messages", "Deleted Messages") next to look-alikes
// made by Outlook or iCloud for Windows ("Sent Items", "Deleted Items"), and
// imapflow's name guess may land on the look-alike. Order: Apple's own name on
// iCloud, then a folder the server itself flags, then imapflow's guess, then
// any common name for that kind of folder.
type SpecialKind = "\\Sent" | "\\Drafts" | "\\Trash" | "\\Junk" | "\\Archive";

const APPLE_NAMES: Record<SpecialKind, string> = {
  "\\Sent": "sent messages",
  "\\Drafts": "drafts",
  "\\Trash": "deleted messages",
  "\\Junk": "junk",
  "\\Archive": "archive",
};

const COMMON_NAMES: Record<SpecialKind, RegExp> = {
  "\\Sent":
    /^(sent|sent messages|sent items|sent mail|envoy[eé]s?|éléments envoyés|gesendet|posta inviata|inviati|enviad[oa]s?)$/i,
  "\\Drafts": /^(drafts?|brouillons|entw[uü]rfe|bozze|borradores)$/i,
  "\\Trash": /^(trash|deleted messages|deleted items|deleted|corbeille|papierkorb)$/i,
  "\\Junk": /^(junk|junk e-?mail|spam|bulk mail|courrier ind[eé]sirable)$/i,
  "\\Archive": /^(archive|archives|all mail)$/i,
};

function isICloud(imapHost?: string | null): boolean {
  return !!imapHost && /(^|\.)mail\.me\.com$/i.test(imapHost);
}

export function pickSpecial(
  all: ListResponse[],
  kind: SpecialKind,
  imapHost?: string | null,
): ListResponse | null {
  if (isICloud(imapHost)) {
    const apple = all.find((f) => f.name.toLowerCase() === APPLE_NAMES[kind]);
    if (apple) return apple;
  }
  return (
    all.find((f) => f.flags?.has(kind)) ??
    all.find((f) => f.specialUse === kind) ??
    all.find((f) => COMMON_NAMES[kind].test(f.name)) ??
    null
  );
}

async function findSpecialFolder(
  client: ImapFlow,
  kind: SpecialKind,
  imapHost?: string | null,
): Promise<string | null> {
  return pickSpecial(await client.list(), kind, imapHost)?.path ?? null;
}

export interface SaveSentResult {
  ok: boolean;
  folder?: string | null;
  skipped?: boolean;
  error?: string;
}

export async function saveToSentFolder(
  acc: AccountLike,
  rawMime: Buffer,
): Promise<SaveSentResult> {
  try {
    return await withImap(acc, async (client) => {
      const sent = await findSpecialFolder(client, "\\Sent", acc.imapHost);
      if (!sent) return { ok: false, folder: null, error: "no Sent folder detected" };
      await client.append(sent, rawMime, ["\\Seen"]);
      return { ok: true, folder: sent };
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Append a composed message to the Drafts folder, flagged as a draft. */
export async function saveToDraftsFolder(
  acc: AccountLike,
  rawMime: Buffer,
): Promise<SaveSentResult> {
  try {
    return await withImap(acc, async (client) => {
      const drafts = await findSpecialFolder(client, "\\Drafts", acc.imapHost);
      if (!drafts) return { ok: false, folder: null, error: "no Drafts folder detected" };
      await client.append(drafts, rawMime, ["\\Draft", "\\Seen"]);
      return { ok: true, folder: drafts };
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Append a message to a folder by name, creating the folder if it is
 * missing. Never throws.
 */
export async function saveToNamedFolder(
  acc: AccountLike,
  name: string,
  rawMime: Buffer,
  flags: string[],
): Promise<SaveSentResult> {
  try {
    return await withImap(acc, async (client) => {
      const all = await client.list();
      let path = all.find((f) => f.name === name || f.path === name)?.path;
      if (!path) {
        const created = await client.mailboxCreate(name);
        path = created?.path ?? name;
      }
      await client.append(path, rawMime, flags);
      return { ok: true, folder: path };
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface DeleteResult {
  deleted: number;
  moved_to_trash: true;
  trash_folder: string;
}

/** Deleting means moving to Trash. Nothing here erases mail. */
export async function deleteMessages(
  acc: AccountLike,
  folder: string,
  uids: number[],
): Promise<DeleteResult> {
  return withImap(acc, async (client) => {
    const trash = await findSpecialFolder(client, "\\Trash", acc.imapHost);
    if (!trash) {
      throw new Error("not deleted: no Trash folder was found, and mail is never erased for good");
    }
    if (trash === folder) {
      throw new Error("not deleted: these are already in Trash. Empty the Trash in your mail app.");
    }
    const lock = await client.getMailboxLock(folder);
    try {
      await safeMove(client, uidRange(uids), trash);
    } finally {
      lock.release();
    }
    return { deleted: uids.length, moved_to_trash: true, trash_folder: trash };
  });
}

export async function createFolder(acc: AccountLike, path: string): Promise<{ path: string }> {
  return withImap(acc, async (client) => {
    await client.mailboxCreate(path);
    return { path };
  });
}

export async function renameFolder(
  acc: AccountLike,
  from: string,
  to: string,
): Promise<{ from: string; to: string }> {
  return withImap(acc, async (client) => {
    await client.mailboxRename(from, to);
    return { from, to };
  });
}

export async function deleteFolder(acc: AccountLike, path: string): Promise<{ path: string }> {
  return withImap(acc, async (client) => {
    const all = await client.list();
    const folder = all.find((f) => f.path === path);
    if (!folder) {
      throw new Error("not deleted: no folder with exactly that path. See list_folders.");
    }
    if (folder.delimiter && all.some((f) => f.path.startsWith(path + folder.delimiter))) {
      throw new Error("not deleted: the folder has folders inside it");
    }
    const { messages } = await client.status(path, { messages: true });
    if (messages !== 0) {
      throw new Error("not deleted: the folder still holds mail. Move it out first.");
    }
    await client.mailboxDelete(path);
    return { path };
  });
}
