import "./hooks.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL = "postgres://u@127.0.0.1:1/x";
const { eq } = await import("drizzle-orm");
const { db } = await import("../src/lib/db/index.ts");
const { oauthAuthCodes } = await import("../src/lib/db/schema.ts");

const checkHidden = (e) => {
  assert.equal(e.code, "ECONNREFUSED");
  const shown = [e.message, e.stack, JSON.stringify(e)].join("\n");
  assert.doesNotMatch(shown, /secret-code|Failed query|select|update/i);
  return true;
};

test("a failed read does not show the query or its parameters", async () => {
  await assert.rejects(
    db.select().from(oauthAuthCodes).where(eq(oauthAuthCodes.code, "secret-code")),
    checkHidden,
  );
});

test("a failed write does not either", async () => {
  await assert.rejects(
    db.update(oauthAuthCodes).set({ codeChallenge: "secret-code" }).where(eq(oauthAuthCodes.code, "secret-code")),
    checkHidden,
  );
});
