import "./hooks.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const { messageIds } = await import("../src/lib/imap.ts");

test("only complete message ids are searched for", () => {
  assert.deepEqual(messageIds(["<a@x>", "Ann's mail of Monday <b.1@y> <c>", " a@x ", null, undefined]), ["<a@x>", "<b.1@y>", "<c>", "<a@x>"]);
  assert.deepEqual(messageIds(["@", "<", "e", "<>", "@x", "a@", "Message from ann@example.com", "<a\r\nb@x>", "<a\0@x>", `<${"a".repeat(600)}@x>`]), []);
});
