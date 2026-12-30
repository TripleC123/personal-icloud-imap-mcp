# iCloud SMTP relay (Cloudflare Worker)

Some hosts (Railway below the Pro plan, among others) block outgoing SMTP.
This Worker runs on Cloudflare's free plan and passes each message to
iCloud's SMTP server (`smtp.mail.me.com:587`, STARTTLS) for the app.

The app uses it only when **both** `SMTP_RELAY_URL` and `SMTP_RELAY_SECRET`
are set. With neither set, the app sends over SMTP directly, as before; with
only one set, nothing is sent.

The relay signs in with one iCloud address, shared by the whole server, so
only one user of the app may send through it: the one in
`RELAY_OWNER_USER_ID`. Anyone else's send is refused and saved to their own
Drafts.

## What a send can end as

| Outcome | Meaning | Where the app puts a copy |
| --- | --- | --- |
| sent | iCloud answered 250 to the end of the message | Sent Messages |
| not_sent | failed before the end of the message, or iCloud refused it | Drafts |
| unknown | the end of the message may have reached iCloud but no clear answer came back | "Send Status Unknown" (flagged) |

The Worker keeps a small log in a Durable Object: request id, stage,
outcome, SMTP reply code and recipient count, never content or addresses.
Entries older than 7 days are deleted on every write and by a daily alarm.
`GET /status/<requestId>` reads one entry (the app's `check_send_status` tool).

Limits enforced here: one From address (`SMTP_FROM`), 100 recipients per
message, 20 MB per message, and daily caps (50 messages, 200 recipients,
50 connection checks) set in `wrangler.toml`.

## Setup

You need a free Cloudflare account and Node.js.

```sh
cd relay
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put SMTP_USER      # your full iCloud address
npx wrangler secret put SMTP_FROM      # same address
npx wrangler secret put SMTP_PASS      # a NEW app-specific password, just for the relay
openssl rand -base64 32                # copy the output, then:
npx wrangler secret put RELAY_SECRET   # paste it
```

`wrangler deploy` prints the Worker's address, like
`https://icloud-smtp-relay.<your-subdomain>.workers.dev`.

Check it before touching the app:

```sh
curl -X POST -H "Authorization: Bearer <RELAY_SECRET>" https://icloud-smtp-relay.<sub>.workers.dev/verify
```

`{"ok":true,...}` means it signed in to iCloud. Then set, on the app's host:

```
SMTP_RELAY_URL=https://icloud-smtp-relay.<sub>.workers.dev
SMTP_RELAY_SECRET=<RELAY_SECRET>
RELAY_OWNER_USER_ID=<your users.id>
```

`RELAY_OWNER_USER_ID` is your row's `id` in the app's database, not the Clerk
ID. Find it by your Clerk user ID (in the Clerk dashboard):

```sql
SELECT id FROM users WHERE clerk_user_id = 'user_...';
```

Don't look it up by email address: another sign-in can add an account with
your address. While the relay is set up and this is missing or wrong, nothing
is sent, by anyone; messages are saved to Drafts.

The account in the app must use the same address as `SMTP_FROM`, or every
send is refused as not_sent.

**Kill switch:** `npx wrangler secret put RELAY_SECRET` with a new value stops
all sends at once. Removing the URL and secret from the app does not stop
sending: the app then sends over SMTP directly.

## Tests

```sh
cd relay && npm test           # SMTP client and header checks, fake server
cd .. && sh relay/test-app/run.sh   # the app's relay client, stubbed
```
