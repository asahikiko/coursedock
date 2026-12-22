#!/bin/bash
# Run the whole stack against the fake provider, with no Docker and no keys:
# fake provider (:3199) + API/relay (:3000/:3100, host-mode harnesses) + web (:5173).
# Requires codex / claude / kimi on PATH for the routes you want to try.
# PORT, RELAY_PORT and WEB_PORT move the API, relay and web ports so several
# worktrees can run side by side; the fake provider is shared when one is already up.
# FAKE_GITHUB=1 also runs a fake GitHub (:3299, or FAKE_GITHUB_PORT) with the student's
# account pre-linked, so the repository chip, Settings and the agent's repository tools
# can be tried; created repositories are local bare repositories served over smart HTTP.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="${DATA_DIR:-$ROOT/data-fake}"
PORT="${PORT:-3000}"
RELAY_PORT="${RELAY_PORT:-3100}"
WEB_PORT="${WEB_PORT:-5173}"
FAKE_PORT=3199
mkdir -p "$DATA"
cd "$ROOT/apps/server"
PIDS=()
if lsof -nP -iTCP:"$FAKE_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "fake provider already listening on :$FAKE_PORT; reusing it"
else
  npx tsx test/fake-provider.ts "$FAKE_PORT" & PIDS+=($!)
fi
# ${arr[@]+"${arr[@]}"} below: bash 3.2 (macOS) treats an empty array as unbound under set -u.
GITHUB_ENV=()
if [ "${FAKE_GITHUB:-0}" = "1" ]; then
  GH_PORT="${FAKE_GITHUB_PORT:-3299}"
  npx tsx test/fake-github.ts "$GH_PORT" "$DATA/fake-github-repos" & PIDS+=($!)
  KEY="$DATA/fake-github-app.pem"
  [ -f "$KEY" ] || openssl genrsa -out "$KEY" 2048 2>/dev/null
  GITHUB_ENV=(GITHUB_ORG=test-org GITHUB_APP_ID=1 GITHUB_CLIENT_ID=cid GITHUB_CLIENT_SECRET=sec GITHUB_APP_PRIVATE_KEY_PATH="$KEY"
    GITHUB_API_ROOT="http://127.0.0.1:$GH_PORT" GITHUB_OAUTH_ROOT="http://127.0.0.1:$GH_PORT" GITHUB_REPOS_PER_STUDENT=5)
fi
env ${GITHUB_ENV[@]+"${GITHUB_ENV[@]}"} CONFIG_DIR="${CONFIG_DIR:-test/fixtures/config-fake}" FAKE_API_KEY=real-secret SANDBOX_MODE=none DATA_DIR="$DATA" PORT="$PORT" RELAY_PORT="$RELAY_PORT" \
  LOG_LEVEL="${LOG_LEVEL:-info}" ADMIN_EMAILS="${ADMIN_EMAILS:-admin@example.com}" npx tsx src/index.ts & PIDS+=($!)
trap 'kill "${PIDS[@]}" 2>/dev/null || true' EXIT
for _ in $(seq 1 40); do curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
DATA_DIR="$DATA" npx tsx src/tools/create-user.ts student@example.edu pass1234 --institute demo >/dev/null
DATA_DIR="$DATA" npx tsx src/tools/create-user.ts admin@example.com pass1234 --institute demo --admin >/dev/null
if [ "${FAKE_GITHUB:-0}" = "1" ]; then
  DATA_DIR="$DATA" npx tsx -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.env.DATA_DIR + '/tabot.db'); db.prepare(\"INSERT OR IGNORE INTO github_accounts (user_id, github_user_id, github_login, org_membership_state) SELECT id, 4242, 'octo', 'active' FROM users WHERE email = 'student@example.edu'\").run();"
  echo "fake GitHub: student@example.edu is linked as @octo (active) in organisation test-org"
fi
echo "accounts: student@example.edu / pass1234 (student, DEMO) and admin@example.com / pass1234 (admin)"
cd "$ROOT/apps/web" && API_ORIGIN="http://127.0.0.1:$PORT" exec npx vite --host 127.0.0.1 --port "$WEB_PORT"
