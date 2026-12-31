# imap-mcp

> Self-hosted remote **MCP server** that lets an AI (Claude, etc.) read, search and send email through **multiple IMAP/SMTP accounts**, and read/write the user's calendar through **CalDAV** — authenticated via **Clerk**.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Built with Next.js](https://img.shields.io/badge/Next.js-15-black)](https://nextjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/Model%20Context%20Protocol-2025--06--18-green)](https://modelcontextprotocol.io)

![screenshot.png](ressources/screenshot.png)

---

## Why

MCP clients (Claude Desktop, Claude.ai, …) can talk to remote servers, but none of them ship with a way to plug **your own** IMAP/SMTP and CalDAV accounts securely. Shoving raw credentials into a client config or shipping them to a third-party SaaS is a non-starter for anything serious.

`imap-mcp` is a tiny, self-hosted Next.js app that:

- authenticates **humans** with Clerk (you get a real sign-in UI, MFA, SSO, whatever Clerk supports),
- authenticates **MCP clients** with OAuth 2.1 (PKCE + Dynamic Client Registration),
- stores an **arbitrary number of IMAP/SMTP and CalDAV accounts** per user, encrypted at rest (AES-256-GCM),
- exposes those accounts to any MCP client through a clean set of tools — emails *and* calendar.

One container, one domain, your server, your keys.

## Features

- 🔐 **Clerk** for user auth — you manage users, not us
- 🔑 **OAuth 2.1** (Authorization Code + PKCE) with **Dynamic Client Registration** (RFC 7591)
- 📬 Unlimited IMAP/SMTP accounts per user, each with its own **HTML signature** (Tiptap editor, DOMPurify-sanitized)
- 🗓️ Unlimited **CalDAV calendar accounts** per user — list/read/create/update/delete events and find free slots, fully timezone-aware (TZID + DST-correct recurrences)
- 🔒 Credentials encrypted with **AES-256-GCM**; OAuth tokens stored as **SHA-256** hashes only
- 🧰 **28 MCP tools**: 20 email tools (list/read/search/send/reply/attach/flag/move/folder ops) + 8 calendar tools (`list_calendar_accounts`, `list_calendars`, `list_events`, `get_event`, `create_event`, `update_event`, `delete_event`, `find_free_slots`)
- 🧪 **Test connection from the list** (IMAP `NOOP` + SMTP `VERIFY`, CalDAV principal-discovery) with per-account status badges and actionable error hints
- ⚡ **Provider presets** on account creation: Gmail, Outlook / Microsoft 365, iCloud, Yahoo, Fastmail, OVH for email — iCloud, Fastmail, Nextcloud, OVH, Baïkal/generic for calendars
- ⚠️ **Live port/SSL consistency warnings** — catches the `wrong version number` trap before it happens
- 🎯 **`/connect` page** with setup steps for Claude and a list of connected apps you can disconnect
- 🎨 Polished UI: light/dark, hero homepage, status badges, shadows, focus rings
- 🐳 Ships as a 2-service `docker-compose` (Postgres + app)

## Architecture

```
┌─────────────────┐   OAuth 2.1 (PKCE + DCR)   ┌──────────────────────────┐
│   MCP client    │ ◀────────────────────────▶ │  /api/oauth/*            │
│ (Claude, …)     │   Bearer-auth'd JSON-RPC   │  /api/mcp   ← tools      │
└─────────────────┘                            │                          │
                                               │   Next.js 15 (App Router)│
┌─────────────────┐   Clerk session            │   /accounts  ← web UI    │
│     Browser     │ ─────────────────────────▶ │                          │
└─────────────────┘                            └──────────────┬───────────┘
                                                              │ Drizzle
                                                        ┌─────▼─────┐
                                                        │ Postgres  │
                                                        └───────────┘
```

The Next.js app is simultaneously:

- the **OAuth Authorization Server** (issues codes and tokens),
- the **OAuth Resource Server** (validates Bearer tokens at `/api/mcp`),
- the **web UI** for users to manage their accounts.

Human auth at the `/authorize` endpoint is delegated to the active Clerk session.

## Stack

| Concern      | Choice                                                  |
| -------------- | ------------------------------------------------------- |
| Framework      | Next.js 15 (App Router), React 19                       |
| Language       | TypeScript (strict)                                     |
| Human auth     | [`@clerk/nextjs`](https://clerk.com)                    |
| Database       | PostgreSQL 16                                           |
| ORM            | [`drizzle-orm`](https://orm.drizzle.team)               |
| IMAP client    | [`imapflow`](https://github.com/postalsys/imapflow)     |
| SMTP client    | [`nodemailer`](https://nodemailer.com)                  |
| CalDAV client  | [`tsdav`](https://github.com/natelindev/tsdav)          |
| iCalendar      | [`ical.js`](https://github.com/kewisch/ical.js) (Mozilla) |
| MCP SDK        | [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk) |
| HTML editor    | [Tiptap](https://tiptap.dev)                            |
| Sanitizer      | [`isomorphic-dompurify`](https://github.com/kkomelin/isomorphic-dompurify) |
| Transport      | **Streamable HTTP** (MCP spec 2025-06-18)               |

## Getting started

### 1. Clone & configure

```bash
git clone <your-fork> imap-mcp
cd imap-mcp
cp .env.example .env
```

Fill in `.env`:

```bash
# Generate a fresh 32-byte master key
openssl rand -base64 32
```

Paste it as `MCP_MASTER_KEY`. Add your Clerk keys (`pk_test_…` / `sk_test_…`) and set `NEXT_PUBLIC_APP_URL` to the public URL of your deployment (e.g. `https://mcp.example.com` or `http://localhost:3000` for local).

To let `forward_message` work, set `FORWARD_ALLOWLIST` — see [Forwarding allowlist](#forwarding-allowlist). Left empty, every forward is refused.

If your host blocks outgoing SMTP, see [`relay/`](relay/README.md). The relay uses one iCloud login, so it also needs `RELAY_OWNER_USER_ID`: only that user can send through it.

⚠️ **Losing `MCP_MASTER_KEY` means losing every stored IMAP/SMTP password.** Back it up.

### 2. Run with Docker

```bash
docker compose up --build
# In another terminal, apply the schema on first install:
docker compose exec app npx drizzle-kit push
```

App is now available at `http://localhost:3000`.

### 3. Add an email account

1. Open the app, sign up with Clerk.
2. Go to **`/accounts/new`**.
3. Click the **iCloud** preset to fill in the hosts, ports and SSL flags.
4. Use an Apple **app-specific password** (appleid.apple.com → Sign-In and Security).

**This server only connects to iCloud.** Saved passwords are sent only to `imap.mail.me.com`, `smtp.mail.me.com`, `caldav.icloud.com` and iCloud's numbered `pNN-caldav.icloud.com` servers, always encrypted. Changing a server or port asks for that password again. To allow another provider, edit `src/lib/known-hosts.ts`.
5. Optionally paste/edit an HTML signature.
6. Save, then click **Test** on the account card. Both IMAP and SMTP must come back green.

### 3b. Add a calendar account (optional)

1. Go to **`/calendars/new`**.
2. Click the **iCloud** preset to fill the CalDAV base URL — `tsdav` auto-discovers the principal and home calendars from there.
3. Use an Apple **app-specific password**.
4. Save, then click **Test connection**: the badge shows the number of calendars discovered.

### 4. Connect your MCP client

Every signed-in user has a built-in guide at **`/connect`**.

1. In Claude (web or desktop app), open **Customize → Connectors → Add → Add custom connector**.
2. Paste `https://<your-domain>/api/mcp`.
3. Sign in. A page shows the app's name and where it sends you back. Press **Allow** only if you started this yourself.

The connector then also works in the Claude phone app, and in Claude Code when you sign in there with the same Claude account.

**Only Claude's website and apps can connect.** Connecting Claude Code directly (`claude mcp add`) or through `mcp-remote` is refused, because those send you back to your own computer instead of claude.ai.

**New apps are refused unless `ALLOW_REGISTRATION=true`.** Turn it on to add a connector, then off again. Apps already connected are not affected.

**To remove an app's access**, open `/connect` and press **Disconnect**. It loses access from its next request. Download links it already has work for up to 15 minutes. Note the App ID shown there first: to reconnect while registration is off, add the connector again in Claude with **your own OAuth client** and that App ID (no secret). This has not been tried in Claude; turning registration on briefly is the sure way.

#### Under the hood

The client will:

1. `GET /.well-known/oauth-protected-resource` — discover the auth server,
2. `POST /api/oauth/register` — auto-register itself (only while `ALLOW_REGISTRATION=true`),
3. open `/api/oauth/authorize` in a browser — you sign in with Clerk and press Allow,
4. `POST /api/oauth/token` — exchange the code for an access token,
5. call `/api/mcp` with `Authorization: Bearer …`.

All of this is handled transparently by conformant MCP clients.

## Troubleshooting

### SMTP test fails with `tls_validate_record_header:wrong version number`

Port/SSL mismatch. The form now warns about this live, and the accounts list surfaces a
hint when the test fails. Use one of:

| Port | SSL/TLS checkbox | Meaning              |
| ---- | ---------------- | -------------------- |
| 465  | ✅ on            | Implicit TLS         |
| 587  | ❌ off           | STARTTLS upgrade     |
| 25   | ❌ off           | Plain (discouraged)  |

### First Docker build fails on `DATABASE_URL is not set`

The builder needs a placeholder at build-time; this repo's `Dockerfile` already sets a
dummy `DATABASE_URL` and `MCP_MASTER_KEY` for the build stage, and receives
`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` / `NEXT_PUBLIC_APP_URL` as build args from
`docker-compose.yml`. Make sure your `.env` defines them before `docker compose up --build`.

### Applying the schema inside Docker

```bash
docker compose exec app node node_modules/drizzle-kit/bin.cjs push
```

(The `drizzle-kit push` command needs `esbuild` at runtime to load the TS config. If
missing, install it in the container: `docker compose exec app npm i esbuild --no-save`.)

## MCP tools

### Reading & searching

| Tool              | Purpose                                                                 |
| ----------------- | ----------------------------------------------------------------------- |
| `list_accounts`   | List the current user's configured accounts                             |
| `list_folders`    | IMAP `LIST` — all mailboxes for a given account                         |
| `list_messages`   | Headers of the N most recent messages in a folder (with filters)        |
| `get_message`     | Full message: headers, text, HTML, attachments metadata (with indexes). Embedded pictures show as short `omitted-image:` notes; large ones are listed as attachments |
| `get_thread`      | Full conversation around a message; Gmail X-GM-THRID fast-path + RFC 5322 References fallback. `cross_folder=true` scans every mailbox. Very long threads are shortened to about 120,000 characters, with a `shortened` field saying what was left out; `full=true` returns everything. |
| `search_messages` | IMAP `SEARCH` by `from`, `to`, `subject`, `body`, date ranges, unread   |
| `get_attachment`  | Return a signed 15-minute HTTPS download URL for an attachment (file never persisted on the MCP server). Images are also previewed inline. `inline_blob=true` opts into returning the raw base64 as an embedded MCP resource. |

### Sending

| Tool              | Purpose                                                                 |
| ----------------- | ----------------------------------------------------------------------- |
| `send_message`    | Send via the account's SMTP, appending the HTML signature and any attachments (files from `create_upload_link`, or small ones as base64); the sent copy is IMAP-appended to the Sent folder (skipped on Gmail, which saves it automatically). |
| `reply_message`   | Reply preserving `In-Reply-To` / `References`; same Sent-folder behavior as `send_message`. Goes to Reply-To when the original has one; `reply_all` keeps everyone on To and Cc. |
| `create_upload_link` | Make a one-time link for uploading a file to attach (see [Attaching files](#attaching-files)). |
| `forward_message` | Forward a message to recipients allowed by `FORWARD_ALLOWLIST` (see [Forwarding allowlist](#forwarding-allowlist); empty = every forward refused). `mode: "inline"` (default) adds a `Fwd:` subject, the comment, the signature, a `---------- Forwarded message ----------` header block (From, Date, Subject, To, Cc) and the sanitized original body with all its attachments (inline `cid:` images included); `mode: "attachment"` attaches the original untouched as a `.eml` (`message/rfc822`). New files can be added with `attachments`. Does not mark the original as read; same Sent-folder behavior as `send_message`. |

### Flags & triage

| Tool              | Purpose                                                                 |
| ----------------- | ----------------------------------------------------------------------- |
| `mark_read`       | Add `\Seen` to one or more UIDs                                         |
| `mark_unread`     | Remove `\Seen`                                                          |
| `flag_messages`   | Add `\Flagged` (the star/favorite)                                      |
| `unflag_messages` | Remove `\Flagged`                                                       |
| `set_flags`       | Add and/or remove arbitrary IMAP flags (`\Answered`, `$Important`, labels…) |

### Mailbox operations

| Tool              | Purpose                                                                 |
| ----------------- | ----------------------------------------------------------------------- |
| `move_messages`   | Move UIDs from one folder to another                                    |
| `copy_messages`   | Copy UIDs to another folder without removing the original               |
| `delete_messages` | Move to Trash. Mail is never erased for good                            |
| `create_folder`   | Create a new IMAP mailbox (supports hierarchical paths)                 |
| `rename_folder`   | Rename or reparent a mailbox                                            |
| `delete_folder`   | Delete an empty mailbox (INBOX is rejected)                             |

### Calendar (CalDAV)

| Tool                     | Purpose                                                                 |
| ------------------------ | ----------------------------------------------------------------------- |
| `list_calendar_accounts` | List the user's CalDAV accounts (independent of email accounts)         |
| `list_calendars`         | Discover the calendar collections of an account (returns `url` for each)|
| `list_events`            | Events in a window. Returns `etag` for optimistic concurrency, `tz`, `startLocal`/`endLocal` and the raw `RRULE`. Pass `expand_recurring=true` to also receive expanded `occurrences[]`. |
| `get_event`              | Fetch a single event (parsed + raw iCal)                                |
| `create_event`           | Create an event. Optional `tz` (IANA name) anchors it to a real timezone — recurrences then survive DST correctly. |
| `update_event`           | Patch an event. Requires the `etag` from list/get; a stale etag returns 412. `tz=null` re-anchors to UTC. |
| `delete_event`           | Delete an event by URL. Pass `etag` for safe optimistic deletion.       |
| `find_free_slots`        | Find free intervals across one or more calendars, with optional working-hours filter (DST-correct in the working-hours tz). |

The authenticated user's ID is always injected from the OAuth token — tools never accept it as an argument, so a client cannot impersonate another user.

### Timezones (calendar)

Every event response carries:

- `start` / `end` — UTC ISO 8601 (always present).
- `startLocal` / `endLocal` — wall-clock string when the event has a `TZID`, otherwise `null`.
- `tz` — IANA timezone name (e.g. `Europe/Paris`) when the event has a `TZID`, otherwise `null` (UTC-stored event).

When creating or updating an event you can:

- **Omit `tz`** → the event is stored in UTC (`Z`). Simplest, correct for one-off events whose moment-in-time is what matters.
- **Pass `tz` (IANA name)** → the event is stored with `DTSTART;TZID=<iana>:<local-time>`. `start`/`end` may be either a *floating* local time (`"2026-05-01T10:00:00"`, interpreted in `tz`) or a zoned/UTC ISO (`"…Z"` or `"…+02:00"`, converted to `tz` local time before storage). This is what you want for recurring events ("every Tuesday at 10:00 Paris time"): each occurrence is reconverted from local to UTC independently, so DST transitions stay correct.

Internals: `src/lib/caldav-tz.ts` uses `Intl.DateTimeFormat` to compute the offset of any IANA zone at any UTC instant — no `tzdata` bundle, no ical.js `TimezoneService` registration. The CalDAV write path emits `TZID=<iana>` without an inline `VTIMEZONE` block; iCloud, Fastmail, Nextcloud and Baïkal accept this. Strict servers that require `VTIMEZONE` will reject those events — fall back to omitting `tz` (UTC mode) until a follow-up adds VTIMEZONE generation.

## Local development

```bash
npm install
# Start postgres however you want (docker, local, …) and export DATABASE_URL
npm run db:push          # apply schema
npm run dev              # Next.js dev server on :3000
npm run typecheck        # strict TypeScript
npm run build            # production build
```

## Data model

```
users(id, clerk_user_id UNIQUE)
mail_accounts(id, user_id, label, email,
              imap_{host,port,secure,user,password_enc},
              smtp_{host,port,secure,user,password_enc},
              signature_html, writing_style, is_default)
calendar_accounts(id, user_id, label,
                  caldav_url, username, password_enc,
                  default_calendar_url, color, is_default)
oauth_clients(id, name, client_secret_hash, redirect_uris[], token_endpoint_auth_method)
oauth_auth_codes(code, client_id, user_id, redirect_uri,
                 code_challenge, code_challenge_method, expires_at, consumed_at)
oauth_tokens(id, access_token_hash UNIQUE, refresh_token_hash,
             client_id, user_id, access_expires_at, refresh_expires_at, revoked_at)
```

## Attaching files

An MCP client can't usefully type a PDF out as base64, so files go in over a separate one-time link:

1. The client computes the file's SHA-256 and calls `create_upload_link` with it and the file name.
2. It opens `upload_url` in a browser, chooses the file and presses Upload, or runs `curl -T file "$upload_url"`.
3. It passes the `upload_id` in `attachments` of `send_message`, `reply_message`, `forward_message` or `save_draft`.

One file may be 14 MB. iCloud takes 20 MB per email after encoding, so 14 MB is also about the most one email can carry in total. Files wait in memory for 30 minutes; a restart or the host putting the app to sleep drops them, and the send then fails with a message that says to upload again.

Tests: `node --test test/*.test.mjs` (Node 22.18 or newer)

## Forwarding allowlist

`forward_message` can send the full content of a mailbox — body and attachments — to another address, so it is locked down by a server-side allowlist that only the administrator controls (an MCP client cannot change it).

- **Where:** the `FORWARD_ALLOWLIST` environment variable (in `.env` with Docker).
- **Format:** entries separated by commas, semicolons or whitespace; case-insensitive.
  - `alice@example.com` — that exact address.
  - `example.com` or `@example.com` — any address at that domain. Exact domain only: `sub.example.com` is **not** covered and must be listed separately.
  - `*` — any address. Use this only if your MCP client confirms each send with you, since `send_message` can already reach any address.
- **Rule:** every recipient in `to`, `cc` **and** `bcc` must match. If one does not, nothing is sent and the tool returns `forward refused: recipient(s) not allowed by FORWARD_ALLOWLIST: …` naming the refused addresses.
- **Default:** empty or unset = every forward is refused, so the feature is off until you opt in.
- **Applies to** `forward_message` only; `send_message` and `reply_message` are not affected.
- **Changing it:** edit `.env`, then `docker compose up -d app` to recreate the container (no rebuild needed).
- **Tip:** prefer exact addresses; allow a whole domain only when you trust every mailbox on it.

Example:

    FORWARD_ALLOWLIST=accounting@example.com, partner.example.org

## Security notes

- Master key: AES-256-GCM, IV per ciphertext, authenticated. Ciphertext = `base64(iv(12) ‖ ct ‖ tag(16))`.
- Passwords are never returned from the REST API — only their encrypted blob is stored.
- Access tokens are **opaque** random strings; DB stores only their SHA-256.
- Refresh tokens rotate on every use (old one is revoked).
- Signatures pass through DOMPurify server-side before storage *and* before being injected into outgoing mail.
- Attachment download URLs are HMAC-SHA256-signed (separate key derived from `MCP_MASTER_KEY`) and expire in 15 minutes. They encode `{userId, accountId, folder, uid, index, exp}` — tampering is rejected in constant time, expired tokens are refused. Files are never written to disk on the MCP server; each request streams directly from IMAP and is garbage-collected after the response.
- Upload links (`/api/uploads/<token>`) are signed with their own key derived from `MCP_MASTER_KEY`, expire in 10 minutes and work once. Each is bound to one user and one file's SHA-256, so a leaked link can only deliver the exact file it was made for, and gives no access to mail. Bodies are read only after the token checks out, and are cut off at 14 MB. Uploaded files stay in memory for 30 minutes (30 MB per user, 60 MB in all) and are never written to disk or the database.
- The `/api/mcp` endpoint always returns `WWW-Authenticate: Bearer resource_metadata="…"` on 401, per RFC 9728.
- Connecting an app always asks first. The approval is signed, tied to the signed-in user and the exact request, and expires in 10 minutes.

## Out of scope (v1)

- XOAUTH2 for Gmail / Outlook IMAP (password/app-password only for now)
- **OAuth 2.0 for Google Calendar (CalDAV)** — Google deprecated basic auth; v1 only supports CalDAV providers that accept app passwords (iCloud, Fastmail, Nextcloud, OVH, Baïkal, …)
- Inline `VTIMEZONE` block generation — events are emitted with `TZID=<iana>` only; strict servers requiring `VTIMEZONE` are unsupported
- IMAP IDLE / push notifications
- Master-key rotation flow (schema supports it, tool not written yet)
- Per-user rate limiting on MCP tools

PRs welcome for any of the above.

## Contributing

Issues and PRs are welcome. Before opening a PR, please:

1. `npm run typecheck` must pass.
2. `npm run build` must pass.
3. Keep the monolith mindset: one Next.js app, one container, boring dependencies.

## License

[MIT](LICENSE) — do whatever you want, no warranty.
