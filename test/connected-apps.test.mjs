// Disconnect ends one app's access for one user, and a renewal cannot slip past
// it. Real route and token code, with the sign-in and database faked. The
// database's own locking is not exercised here.
import "./hooks.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, mock, test } from "node:test";

process.env.DATABASE_URL = "postgres://u@127.0.0.1:1/x";

const fakeClerk = `export const getCurrentUserRowId = async () => "user-1";`;
registerHooks({
  resolve(spec, ctx, next) {
    if (spec !== "@/lib/auth/clerk") return next(spec, ctx);
    return { url: `data:text/javascript,${encodeURIComponent(fakeClerk)}`, shortCircuit: true };
  },
});

const { PgDialect } = await import("drizzle-orm/pg-core");
const { db } = await import("@/lib/db");
const { exchangeAuthCode, refreshTokenPair, sha256 } = await import("@/lib/auth/oauth");
const { DELETE } = await import("@/app/api/connected-apps/[clientId]/route");

const dialect = new PgDialect();
let log; // what ran inside the transaction, in order
let found; // the row read before the transaction
let updated; // rows each UPDATE returns

const tx = {
  execute: async (q) => void log.push({ op: "lock", ...dialect.sqlToQuery(q) }),
  insert: () => ({ values: async (v) => void log.push({ op: "insert", values: v }) }),
  update: () => ({
    set: (values) => ({
      where: (cond) => {
        log.push({ op: "update", values, ...dialect.sqlToQuery(cond) });
        const rows = async () => updated;
        return { returning: rows, then: (ok, fail) => rows().then(ok, fail) };
      },
    }),
  }),
};
mock.method(db, "transaction", async (run) => run(tx));
mock.method(db, "select", () => ({ from: () => ({ where: () => ({ limit: async () => (found ? [found] : []) }) }) }));

beforeEach(() => {
  log = [];
  found = { userId: "user-1", clientId: "mcp_a" };
  updated = [{ id: "t1" }];
});

const disconnect = (clientId) =>
  DELETE(new Request("https://app.test", { method: "DELETE" }), { params: Promise.resolve({ clientId }) });
const lockedFirst = () => {
  assert.equal(log[0].op, "lock");
  assert.match(log[0].sql, /pg_advisory_xact_lock/);
  assert.deepEqual(log[0].params, ["user-1:mcp_a"]);
};

test("Disconnect ends codes and tokens for that user and app only", async () => {
  assert.equal((await disconnect("mcp_a")).status, 200);
  lockedFirst();
  const updates = log.filter((e) => e.op === "update");
  assert.equal(updates.length, 2);
  for (const u of updates) {
    assert.match(u.sql, /"user_id" = \$1/);
    assert.match(u.sql, /"client_id" = \$2/);
    assert.deepEqual(u.params.slice(0, 2), ["user-1", "mcp_a"]);
  }
});

test("an app with no access of this user's gives 404", async () => {
  updated = [];
  assert.equal((await disconnect("mcp_a")).status, 404);
});

test("a renewal locks first and gives nothing if its token was revoked", async () => {
  updated = [];
  assert.equal(await refreshTokenPair("r", "mcp_a"), null);
  lockedFirst();
  assert.equal(log.some((e) => e.op === "insert"), false);
});

test("a renewal only takes a live token of the same app", async () => {
  updated = [];
  await refreshTokenPair("r", "mcp_a");
  const { sql } = log[1];
  assert.match(sql, /"refresh_token_hash" = \$1 and .*"client_id" = \$2/);
  assert.match(sql, /"revoked_at" is null/);
  assert.match(sql, /"refresh_expires_at" > \$3/);
});

test("a renewal with no matching token changes nothing", async () => {
  found = undefined;
  assert.equal(await refreshTokenPair("r", "mcp_other"), null);
  assert.deepEqual(log, []);
});

test("a good renewal returns a new pair", async () => {
  updated = [{ userId: "user-1", clientId: "mcp_a", scope: null }];
  const pair = await refreshTokenPair("r", "mcp_a");
  assert.ok(pair.access_token && pair.refresh_token);
  assert.equal(log.at(-1).values.accessTokenHash, sha256(pair.access_token));
});

test("a code is refused for another app or callback", async () => {
  const verifier = "v";
  const row = {
    userId: "user-1",
    clientId: "mcp_a",
    redirectUri: "https://claude.ai/cb",
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    codeChallengeMethod: "S256",
    scope: null,
  };
  updated = [row];
  const input = { code: "c", clientId: "mcp_a", redirectUri: row.redirectUri, verifier };
  assert.equal(await exchangeAuthCode({ ...input, clientId: "mcp_other" }), null);
  assert.equal(await exchangeAuthCode({ ...input, redirectUri: "https://claude.ai/other" }), null);
  assert.equal(log.some((e) => e.op === "insert"), false);
  assert.ok(await exchangeAuthCode(input));
});

test("a code exchange locks first, and a wrong verifier still uses the code up", async () => {
  const row = {
    userId: "user-1",
    clientId: "mcp_a",
    redirectUri: "https://claude.ai/cb",
    codeChallenge: "not-the-hash",
    codeChallengeMethod: "S256",
    scope: null,
  };
  updated = [row];
  const input = { code: "c", clientId: "mcp_a", redirectUri: row.redirectUri, verifier: "v" };
  assert.equal(await exchangeAuthCode(input), null);
  lockedFirst();
  assert.ok(log[1].values.consumedAt);
  assert.match(log[1].sql, /"consumed_at" is null/);
  assert.match(log[1].sql, /"expires_at" > \$2/);
  assert.equal(log.some((e) => e.op === "insert"), false);
});
