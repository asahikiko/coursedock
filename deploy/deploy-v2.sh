#!/bin/bash
# Run ON the production host for a manual deploy: fast-forward to origin/main
# (pass --no-pull to deploy the working tree as is), install deps if the
# lockfile changed, build the web app, rebuild the sandbox image if the
# Dockerfile changed, restart the unit, and wait for health. Routine deploys
# happen on their own through deploy/autopull-v2.sh (docs/deployment.md); this
# writes the same .deploy-stamp, so the timer sees a manual deploy as done.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"
if [ "${1:-}" != "--no-pull" ]; then
  git fetch -q origin
  git merge --ff-only origin/main
fi
STAMP=.deploy-stamp
prev_lock=$(grep '^lock=' $STAMP 2>/dev/null | cut -d= -f2 || true)
prev_docker=$(grep '^docker=' $STAMP 2>/dev/null | cut -d= -f2 || true)
lock=$(sha256sum pnpm-lock.yaml | cut -c1-16)
dockerfile=$(sha256sum docker/sandbox.Dockerfile | cut -c1-16)
[ "$lock" = "$prev_lock" ] || pnpm install --frozen-lockfile --reporter=append-only
pnpm --filter @coursedock/web build
[ "$dockerfile" = "$prev_docker" ] || docker build -f docker/sandbox.Dockerfile -t coursedock-sandbox:latest .
printf 'head=%s\nlock=%s\ndocker=%s\n' "$(git rev-parse HEAD)" "$lock" "$dockerfile" > $STAMP
systemctl --user restart coursedock.service
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:3200/healthz >/dev/null 2>&1 && { echo "v2 healthy"; exit 0; }; sleep 1; done
echo "v2 did not become healthy; see: journalctl --user -u coursedock -n 50" >&2
exit 1
