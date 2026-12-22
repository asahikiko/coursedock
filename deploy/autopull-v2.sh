#!/bin/sh
# Auto-pull deploy for CourseDock, v1's deploy/autopull.sh recipe applied to
# this checkout. Run from coursedock-autopull.timer (every two minutes) or cron:
#   */2 * * * * /bin/sh ~/coursedock/deploy/autopull-v2.sh
#
# Fast-forwards the checkout to origin/main and then, depending on what changed:
# installs dependencies when the lockfile changed, builds the web app when the
# web app or the contracts changed, rebuilds the sandbox image when the
# Dockerfile changed, typechecks the server before touching it, and restarts
# coursedock.service and waits for the loopback health check. A push that fails
# its typecheck or build leaves the old process serving. Docs-only changes need
# nothing and get nothing.
#
# State: data/autopull.log (activity; quiet no-op when up to date),
# .deploy-stamp (what is deployed: commit, lockfile and Dockerfile hashes, shared
# with deploy/deploy-v2.sh), data/autopull-failed (the commit whose deploy failed,
# retried after half an hour or as soon as origin/main moves).
# COURSEDOCK_V2_PORT / COURSEDOCK_V2_UNIT override the health port (default: PORT in
# .env.local, else 3200) and the unit name.
set -u
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO=${COURSEDOCK_V2_REPO:-$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)}
STATE=$REPO/data
LOG=$STATE/autopull.log
STAMP=$REPO/.deploy-stamp
FAILED=$STATE/autopull-failed
LOCK=$STATE/autopull.lockdir
UNIT=${COURSEDOCK_V2_UNIT:-coursedock.service}
PATH="$HOME/.local/bin:/snap/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH

cd "$REPO" || exit 1
mkdir -p "$STATE"
log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"; }
stamp() { grep "^$1=" "$STAMP" 2>/dev/null | head -n 1 | cut -d= -f2; }

PORT=${COURSEDOCK_V2_PORT:-$(grep '^PORT=' .env.local 2>/dev/null | head -n 1 | cut -d= -f2)}
HEALTH_URL="http://127.0.0.1:${PORT:-3200}/healthz"

wait_for_health() {
  i=0
  while [ "$i" -lt 30 ]; do
    if command -v curl >/dev/null 2>&1; then
      curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1
    else
      node -e 'fetch(process.argv[1]).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' "$HEALTH_URL" >/dev/null 2>&1
    fi
    if [ "$?" -eq 0 ]; then
      log "health check passed ($HEALTH_URL)"
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  log "HEALTH CHECK FAILED ($HEALTH_URL)"
  return 1
}

# A deploy that fails for this commit is recorded and left alone for half an
# hour (or until origin/main moves), so a broken push does not rebuild every
# two minutes; a fetch failure is never recorded, it is simply retried.
fail() {
  log "$1"
  printf '%s\n' "$NEW" > "$FAILED"
  exit 1
}

# One run at a time. An image build can take a long time on this host, so a
# lock is only considered stale after two hours.
if ! mkdir "$LOCK" 2>/dev/null; then
  find "$LOCK" -maxdepth 0 -mmin +120 -exec rmdir {} \; 2>/dev/null
  exit 0
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

git fetch -q origin main 2>>"$LOG" || { log "fetch failed"; exit 1; }
OLD=$(git rev-parse HEAD)
NEW=$(git rev-parse origin/main)
if [ "$OLD" != "$NEW" ]; then
  if git merge-base --is-ancestor "$NEW" "$OLD"; then
    log "PULL WAITING: deployed checkout $(git rev-parse --short "$OLD") is ahead of origin/main $(git rev-parse --short "$NEW")"
    exit 0
  fi
  if ! git merge-base --is-ancestor "$OLD" "$NEW"; then
    log "PULL BLOCKED: deployed checkout and origin/main have diverged"
    exit 1
  fi
  if ! git merge --ff-only -q origin/main >>"$LOG" 2>&1; then
    log "PULL BLOCKED: cannot fast-forward to $(git rev-parse --short "$NEW") (dirty checkout or diverged history)"
    exit 1
  fi
  log "pulled $(git rev-parse --short "$OLD") -> $(git rev-parse --short "$NEW")"
fi

# What is deployed, and what still has to happen for HEAD to be. The stamp is
# also written by deploy/deploy-v2.sh, so a manual deploy counts.
DEPLOYED=$(stamp head)
LOCK_NOW=$(sha256sum pnpm-lock.yaml | cut -c1-16)
DOCKER_NOW=$(sha256sum docker/sandbox.Dockerfile | cut -c1-16)
if [ "$DEPLOYED" = "$NEW" ] && [ "$(stamp lock)" = "$LOCK_NOW" ] && [ "$(stamp docker)" = "$DOCKER_NOW" ]; then
  exit 0
fi
if [ "$(sed -n '1p' "$FAILED" 2>/dev/null)" = "$NEW" ] && [ -n "$(find "$FAILED" -mmin -30 2>/dev/null)" ]; then
  exit 0
fi

if [ -n "$DEPLOYED" ] && git cat-file -e "$DEPLOYED^{commit}" 2>/dev/null; then
  CHANGED=$(git diff --name-only "$DEPLOYED" "$NEW")
  log "deploying $(git rev-parse --short "$DEPLOYED") -> $(git rev-parse --short "$NEW") ($(printf '%s\n' "$CHANGED" | grep -c .) files)"
else
  # Nothing recorded (first run, or a checkout deployed before the stamp carried a commit): do everything.
  CHANGED=$(git ls-files)
  log "deploying $(git rev-parse --short "$NEW") in full (no deployed commit recorded)"
fi
touches() { printf '%s\n' "$CHANGED" | grep -Eq "$1"; }

if [ "$(stamp lock)" != "$LOCK_NOW" ]; then
  log "dependencies changed - pnpm install"
  pnpm install --frozen-lockfile --reporter=append-only >>"$LOG" 2>&1 || fail "pnpm install FAILED"
fi

# The server is typechecked before anything restarts, the way v1 syntax-checked
# its modules: tsx runs TypeScript without checking it, so this is what keeps a
# broken push from taking the service down.
if touches '^(apps/server/|packages/contracts/|pnpm-lock\.yaml$)'; then
  log "server code changed - typecheck"
  pnpm --filter @coursedock/contracts --filter @coursedock/server typecheck >>"$LOG" 2>&1 || fail "RESTART SKIPPED: typecheck failed on changed server code; old process left running"
fi

if touches '^(apps/web/|packages/contracts/|pnpm-lock\.yaml$)' || [ ! -f apps/web/dist/index.html ]; then
  log "web app changed - build"
  pnpm --filter @coursedock/web build >>"$LOG" 2>&1 || fail "web build FAILED; old build left in place"
fi

if [ "$(stamp docker)" != "$DOCKER_NOW" ]; then
  log "sandbox Dockerfile changed - docker build"
  docker build -f docker/sandbox.Dockerfile -t coursedock-sandbox:latest . >>"$LOG" 2>&1 || fail "docker build FAILED; old image left in place"
fi

# Units are symlinks into deploy/, so a change there is picked up by a reload.
if touches '^deploy/.*\.(service|timer)$' && command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload >>"$LOG" 2>&1 && log "systemd units reloaded"
fi

# Everything the process loads at boot restarts it: server and web sources, the
# contracts, config/*.yaml, dependencies. Docs, skills, tests, the deploy files
# and the dev tooling do not.
if touches '^(apps/server/src/|apps/web/(src|index\.html|vite\.config)|packages/[^/]+/src/|config/|pnpm-lock\.yaml$|package\.json$|apps/[^/]+/package\.json$|packages/[^/]+/package\.json$)'; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user is-enabled --quiet "$UNIT" 2>/dev/null; then
    log "restarting $UNIT"
    systemctl --user restart "$UNIT" >>"$LOG" 2>&1 || fail "restart through systemd FAILED ($UNIT)"
    wait_for_health || fail "RESTART FAILED: $UNIT did not become healthy; see journalctl --user -u ${UNIT%.service} -n 50"
  else
    log "RESTART SKIPPED: $UNIT is not an enabled systemd user unit here"
  fi
fi

printf 'head=%s\nlock=%s\ndocker=%s\n' "$NEW" "$LOCK_NOW" "$DOCKER_NOW" > "$STAMP"
rm -f "$FAILED"
log "deployed $(git rev-parse --short "$NEW")"
