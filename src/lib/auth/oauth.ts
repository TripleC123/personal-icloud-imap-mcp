import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, max, min, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  oauthAuthCodes,
  oauthClients,
  oauthTokens,
  type OAuthToken,
} from "@/lib/db/schema";

const AUTH_CODE_TTL_SECONDS = 10 * 60;

function accessTokenTtl(): number {
  return Number(process.env.OAUTH_ACCESS_TOKEN_TTL ?? 3600);
}
function refreshTokenTtl(): number {
  return Number(process.env.OAUTH_REFRESH_TOKEN_TTL ?? 60 * 60 * 24 * 30);
}

export function appBaseUrl(): string {
  const v = process.env.NEXT_PUBLIC_APP_URL;
  if (!v) throw new Error("NEXT_PUBLIC_APP_URL is required");
  return v.replace(/\/$/, "");
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function verifyPkce(
  verifier: string,
  challenge: string,
  method: string,
): boolean {
  if (method === "plain") return verifier === challenge;
  if (method !== "S256") return false;
  const digest = createHash("sha256").update(verifier).digest();
  return digest.toString("base64url") === challenge;
}

export async function registerClient(input: {
  redirectUris: string[];
  name?: string;
  tokenEndpointAuthMethod?: string;
}): Promise<{ client_id: string; client_secret?: string }> {
  const clientId = `mcp_${randomToken(12)}`;
  const authMethod = input.tokenEndpointAuthMethod ?? "none";
  let clientSecret: string | undefined;
  let clientSecretHash: string | null = null;
  if (authMethod !== "none") {
    clientSecret = randomToken(32);
    clientSecretHash = sha256(clientSecret);
  }
  await db.insert(oauthClients).values({
    id: clientId,
    clientSecretHash,
    redirectUris: input.redirectUris,
    name: input.name ?? null,
    tokenEndpointAuthMethod: authMethod,
  });
  return { client_id: clientId, client_secret: clientSecret };
}

export async function loadClient(clientId: string) {
  const [row] = await db
    .select()
    .from(oauthClients)
    .where(eq(oauthClients.id, clientId))
    .limit(1);
  return row ?? null;
}

export async function createAuthCode(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string | null;
}): Promise<string> {
  const code = randomToken(32);
  await db.insert(oauthAuthCodes).values({
    code,
    clientId: input.clientId,
    userId: input.userId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: input.codeChallengeMethod,
    scope: input.scope,
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_SECONDS * 1000),
  });
  return code;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type TokenPair = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: "Bearer";
  scope: string | null;
};

/**
 * One at a time per user and app, until the transaction ends. Without it, a
 * renewal running during a disconnect would leave a new token behind.
 */
async function lockApp(tx: Tx, userId: string, clientId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${userId}:${clientId}`}, 0))`);
}

async function issueTokenPair(
  tx: Tx,
  input: { clientId: string; userId: string; scope: string | null },
): Promise<TokenPair> {
  const access = randomToken(32);
  const refresh = randomToken(32);
  const accessTtl = accessTokenTtl();
  await tx.insert(oauthTokens).values({
    accessTokenHash: sha256(access),
    refreshTokenHash: sha256(refresh),
    clientId: input.clientId,
    userId: input.userId,
    scope: input.scope,
    accessExpiresAt: new Date(Date.now() + accessTtl * 1000),
    refreshExpiresAt: new Date(Date.now() + refreshTokenTtl() * 1000),
  });
  return { access_token: access, refresh_token: refresh, expires_in: accessTtl, token_type: "Bearer", scope: input.scope };
}

/** Uses the code up even when the rest does not match. */
export async function exchangeAuthCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  verifier: string;
}): Promise<TokenPair | null> {
  const [found] = await db.select().from(oauthAuthCodes).where(eq(oauthAuthCodes.code, input.code)).limit(1);
  if (!found) return null;
  return db.transaction(async (tx) => {
    await lockApp(tx, found.userId, found.clientId);
    const [row] = await tx
      .update(oauthAuthCodes)
      .set({ consumedAt: new Date() })
      .where(
        and(
          eq(oauthAuthCodes.code, input.code),
          isNull(oauthAuthCodes.consumedAt),
          gt(oauthAuthCodes.expiresAt, new Date()),
        ),
      )
      .returning();
    if (!row || row.clientId !== input.clientId || row.redirectUri !== input.redirectUri) return null;
    if (!verifyPkce(input.verifier, row.codeChallenge, row.codeChallengeMethod)) return null;
    return issueTokenPair(tx, row);
  });
}

export async function refreshTokenPair(refresh: string, clientId: string): Promise<TokenPair | null> {
  const mine = and(eq(oauthTokens.refreshTokenHash, sha256(refresh)), eq(oauthTokens.clientId, clientId));
  const [found] = await db.select().from(oauthTokens).where(mine).limit(1);
  if (!found) return null;
  return db.transaction(async (tx) => {
    await lockApp(tx, found.userId, clientId);
    const [row] = await tx
      .update(oauthTokens)
      .set({ revokedAt: new Date() })
      .where(and(mine, isNull(oauthTokens.revokedAt), gt(oauthTokens.refreshExpiresAt, new Date())))
      .returning();
    return row ? issueTokenPair(tx, row) : null;
  });
}

/** Apps that can still reach this user's mail, one row per registered app. */
export async function listConnectedApps(userId: string) {
  const live = sql`${oauthTokens.revokedAt} is null and greatest(${oauthTokens.accessExpiresAt}, ${oauthTokens.refreshExpiresAt}) > now()`;
  return db
    .select({
      clientId: oauthTokens.clientId,
      name: oauthClients.name,
      redirectUris: oauthClients.redirectUris,
      connectedAt: min(oauthTokens.createdAt),
      renewedAt: max(oauthTokens.createdAt),
    })
    .from(oauthTokens)
    .leftJoin(oauthClients, eq(oauthClients.id, oauthTokens.clientId))
    .where(eq(oauthTokens.userId, userId))
    .groupBy(oauthTokens.clientId, oauthClients.id)
    .having(sql`bool_or(${live})`)
    .orderBy(desc(max(oauthTokens.createdAt)));
}

/** Ends all of this app's access to this user. False if it had none. */
export async function disconnectApp(userId: string, clientId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockApp(tx, userId, clientId);
    const now = new Date();
    await tx
      .update(oauthAuthCodes)
      .set({ consumedAt: now })
      .where(and(eq(oauthAuthCodes.userId, userId), eq(oauthAuthCodes.clientId, clientId), isNull(oauthAuthCodes.consumedAt)));
    const ended = await tx
      .update(oauthTokens)
      .set({ revokedAt: now })
      .where(and(eq(oauthTokens.userId, userId), eq(oauthTokens.clientId, clientId), isNull(oauthTokens.revokedAt)))
      .returning({ id: oauthTokens.id });
    return ended.length > 0;
  });
}

export async function resolveAccessToken(access: string): Promise<OAuthToken | null> {
  const hash = sha256(access);
  const [row] = await db
    .select()
    .from(oauthTokens)
    .where(
      and(
        eq(oauthTokens.accessTokenHash, hash),
        gt(oauthTokens.accessExpiresAt, new Date()),
        isNull(oauthTokens.revokedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function revokeByAccessToken(access: string): Promise<void> {
  const hash = sha256(access);
  await db
    .update(oauthTokens)
    .set({ revokedAt: new Date() })
    .where(eq(oauthTokens.accessTokenHash, hash));
}

export async function revokeByRefreshToken(refresh: string): Promise<void> {
  const hash = sha256(refresh);
  await db
    .update(oauthTokens)
    .set({ revokedAt: new Date() })
    .where(eq(oauthTokens.refreshTokenHash, hash));
}
