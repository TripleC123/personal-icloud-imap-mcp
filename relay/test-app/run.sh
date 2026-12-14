#!/bin/sh
# Tests the app's relay client (src/lib/smtp.ts, relay.ts, send-ledger.ts)
# with fetch and IMAP stubbed out. Run from the repository root:
#   sh relay/test-app/run.sh
set -e
d=./relay/test-app
npx esbuild "$d/relay-client.test.ts" --bundle --platform=node --format=esm \
  --outfile=./.relay-client-test.mjs --log-level=error \
  --alias:@/lib/imap="$d/imap-stub.ts" --alias:@/lib/crypto="$d/crypto-stub.ts" \
  --alias:@/lib/smtp=./src/lib/smtp.ts --alias:@/lib/relay=./src/lib/relay.ts \
  --alias:@/lib/send-ledger=./src/lib/send-ledger.ts \
  --external:isomorphic-dompurify \
  --banner:js="import{createRequire}from'module';const require=createRequire(import.meta.url);"
trap 'rm -f ./.relay-client-test.mjs' EXIT
node ./.relay-client-test.mjs
