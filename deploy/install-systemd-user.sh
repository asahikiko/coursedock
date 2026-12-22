#!/bin/sh
# Install (or refresh) the v2 user units on the production host: the app unit and
# the autopull timer that deploys origin/main every two minutes. Symlinks point
# into this checkout, so unit changes arrive with the code (docs/deployment.md).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
EXPECTED_REPO=$HOME/coursedock
UNIT_DIR=$HOME/.config/systemd/user

if [ "$REPO" != "$EXPECTED_REPO" ]; then
  echo "expected checkout at $EXPECTED_REPO (found $REPO); the units name that path" >&2
  exit 1
fi
if [ ! -x "$HOME/.local/bin/node" ]; then
  echo "missing executable $HOME/.local/bin/node (Node.js >= 22.13 is required)" >&2
  exit 1
fi
if ! command -v pnpm >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/pnpm" ]; then
  echo "pnpm is not on PATH or in $HOME/.local/bin (the deploy steps need it)" >&2
  exit 1
fi
if [ ! -f "$REPO/.env.local" ]; then
  echo "missing $REPO/.env.local (copy deploy/env.local.example and set the ports and DATA_DIR)" >&2
  exit 1
fi

mkdir -p "$UNIT_DIR"
for unit in coursedock.service coursedock-autopull.service coursedock-autopull.timer; do
  ln -sfn "$REPO/deploy/$unit" "$UNIT_DIR/$unit"
done

systemctl --user daemon-reload
systemctl --user enable coursedock.service coursedock-autopull.timer
systemctl --user start coursedock-autopull.timer
echo "installed; next check: $(systemctl --user list-timers coursedock-autopull.timer --no-pager | sed -n 2p)"
