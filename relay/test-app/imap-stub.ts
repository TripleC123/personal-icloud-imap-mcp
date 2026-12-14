export type AccountLike = Record<string, unknown>;
export const calls: { fn: string; raw: string; extra?: unknown }[] = [];
export async function saveToSentFolder(_a: unknown, raw: Buffer) { calls.push({ fn: "sent", raw: raw.toString() }); return { ok: true, folder: "Sent Messages" }; }
export async function saveToDraftsFolder(_a: unknown, raw: Buffer) { calls.push({ fn: "drafts", raw: raw.toString() }); return { ok: true, folder: "Drafts" }; }
export async function saveToNamedFolder(_a: unknown, name: string, raw: Buffer, flags: string[]) { calls.push({ fn: "named:" + name, raw: raw.toString(), extra: flags }); return { ok: true, folder: name }; }
