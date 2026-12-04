#!/usr/bin/env bash
# Ship production in one command. SHIPPING.md, at the root of this repo, says when to run it.
#
#   scripts/ship.sh [--dry-run] [--yes] [--spacewalk <path>]
#
# 1. Checks this repo is on a clean main, level with origin, and that spacewalk's main is pushed.
# 2. Checks the spacewalk-remote that spacewalk pins is the remote/ this repo has: published, and
#    nothing in remote/src changed since. If not, it stops and names the SHIPPING.md step missed.
# 3. Moves viewer.pin to spacewalk's origin/main and commits that straight to main.
# 4. Tags prod-YYYY-MM-DD (.1, .2 for a second release that day), pushes, and runs deploy-prod.sh.
#
# --dry-run does the checks and prints what would ship, changing nothing. --yes skips the prompt.
# --spacewalk (else SPACEWALK_DIR, else the checkout next to this one) says where spacewalk is.
set -euo pipefail

USAGE="usage: scripts/ship.sh [--dry-run] [--yes] [--spacewalk <path>]"
DRY_RUN=0 YES=0
while (($#)); do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --yes) YES=1; shift ;;
    --spacewalk) SPACEWALK_DIR="${2:?$USAGE}"; shift 2 ;;
    --spacewalk=*) SPACEWALK_DIR="${1#--spacewalk=}"; shift ;;
    *) echo "$USAGE" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SPACEWALK_DIR="${SPACEWALK_DIR:-$REPO_ROOT/../spacewalk}"
PACKAGE=@aidenlab/spacewalk-remote
stop() { echo "ship: $*" >&2; exit 1; }
[[ -d "$SPACEWALK_DIR/.git" ]] || stop "no spacewalk checkout at $SPACEWALK_DIR; pass --spacewalk"
# shellcheck source=scripts/viewer-pin.sh
source "$REPO_ROOT/scripts/viewer-pin.sh"
mcp() { git -C "$REPO_ROOT" "$@"; }
sw() { git -C "$SPACEWALK_DIR" "$@"; }

# 1. Both repos.
mcp fetch -q --prune --tags origin
[[ "$(mcp branch --show-current)" == main ]] || stop "check out main in spacewalk-mcp first"
[[ -z "$(mcp status --porcelain)" ]] || stop "spacewalk-mcp has uncommitted changes; commit or stash them first"
if ! mcp merge-base --is-ancestor HEAD origin/main; then
  stop "spacewalk-mcp's main has commits origin does not; push or drop them first"
fi
mcp merge -q --ff-only origin/main

sw fetch -q --prune origin
if sw rev-parse -q --verify refs/heads/main >/dev/null && ! sw merge-base --is-ancestor main origin/main; then
  stop "spacewalk's main has commits origin does not. Push them first (SHIPPING.md: merge to main and push)"
fi
[[ -z "$(sw status --porcelain)" ]] || echo "note: spacewalk has uncommitted changes. They do not ship: only spacewalk's origin/main does."

# 2. spacewalk-remote: what spacewalk pins must be what remote/ holds.
PINNED="$(sw show origin/main:package.json | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () =>
    process.stdout.write(JSON.parse(s).dependencies?.[process.argv[1]] ?? ""))' "$PACKAGE")"
LOCAL="$(node -p 'require(process.argv[1]).version' "$REPO_ROOT/remote/package.json")"
[[ "$PINNED" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] \
  || stop "spacewalk's package.json has $PACKAGE '$PINNED', not an exact version. Set the exact published version (SHIPPING.md, step 8)"
mcp rev-parse -q --verify "refs/tags/v$PINNED" >/dev/null \
  || stop "spacewalk pins $PACKAGE $PINNED, but there is no tag v$PINNED: it was never published from here (SHIPPING.md, steps 5-7)"
if ! mcp diff --quiet "v$PINNED" HEAD -- remote/src; then
  if [[ "$LOCAL" == "$PINNED" ]]; then
    stop "remote/src changed since $PACKAGE $PINNED was published. Raise the version and publish (SHIPPING.md, steps 3-7), then set it in spacewalk (steps 8-10)"
  elif npm view "$PACKAGE@$LOCAL" version >/dev/null 2>&1; then
    stop "remote/src changed since $PINNED, which spacewalk pins. $LOCAL is published: set it in spacewalk's package.json, merge and push (SHIPPING.md, steps 8-10)"
  else
    stop "remote/src changed since $PINNED, which spacewalk pins, and $LOCAL is not on npm. Publish it (SHIPPING.md, steps 5-7), then set it in spacewalk (steps 8-10)"
  fi
fi

# 3. What would ship.
OLD_PIN="$(head -n 1 "$REPO_ROOT/viewer.pin")"
NEW_PIN="$(sw rev-parse origin/main)"
LAST_TAG="$(mcp tag -l 'prod-*' --sort=-creatordate | head -n 1)"
if [[ "$OLD_PIN" == "$NEW_PIN" && -n "$LAST_TAG" && "$(mcp rev-parse "$LAST_TAG^{commit}")" == "$(mcp rev-parse HEAD)" ]]; then
  echo "Nothing new since $LAST_TAG: spacewalk-mcp and spacewalk are both as it shipped them."
  exit 0
fi
TAG="prod-$(date +%F)" N=0
while mcp rev-parse -q --verify "refs/tags/$TAG" >/dev/null; do N=$((N + 1)); TAG="prod-$(date +%F).$N"; done

echo "Ships as $TAG, with $PACKAGE $PINNED."
echo "spacewalk-mcp: ${LAST_TAG:-no earlier release} -> $(mcp rev-parse --short HEAD)"
[[ -n "$LAST_TAG" ]] && mcp log --oneline --no-merges "$LAST_TAG..HEAD" -- . ':!viewer.pin' | sed 's/^/  /'
if [[ "$OLD_PIN" == "$NEW_PIN" ]]; then
  echo "spacewalk: unchanged at $(sw rev-parse --short "$NEW_PIN")"
else
  echo "spacewalk: $(sw rev-parse --short "$OLD_PIN") -> $(sw rev-parse --short "$NEW_PIN")"
  sw log --oneline --no-merges "$OLD_PIN..$NEW_PIN" | sed 's/^/  /'
fi
if ((DRY_RUN)); then echo "Dry run: nothing was changed."; exit 0; fi
if ((!YES)); then
  read -r -p "Commit the pin to main, push $TAG and deploy it to production? [y/N] " answer
  [[ "$answer" =~ ^[Yy]$ ]] || stop "nothing was changed"
fi

# 4. Pin, tag, deploy.
if [[ "$OLD_PIN" != "$NEW_PIN" ]]; then
  pin_viewer "$SPACEWALK_DIR" "$REPO_ROOT/viewer.pin" "$NEW_PIN"
  mcp commit -q -m "pin spacewalk to $(sw rev-parse --short "$NEW_PIN")" -m "$(sw log -1 --format=%s "$NEW_PIN")" -- viewer.pin
  mcp push -q origin main
fi
mcp tag "$TAG" HEAD
mcp push -q origin "refs/tags/$TAG"
exec "$REPO_ROOT/scripts/deploy-prod.sh" "$TAG" --spacewalk "$SPACEWALK_DIR"
