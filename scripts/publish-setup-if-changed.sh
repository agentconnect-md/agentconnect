#!/bin/sh
# publish-npm.mjs passes the last published npm tag, the next version or dist-tag, and prepare|publish.
set -eu

LAST_TAG="${1:-}"
VALUE="$2"
MODE="${3:-publish}"
REPO_ROOT=$(git rev-parse --show-toplevel)

restore_manifest() {
  git -C "$REPO_ROOT" restore --source=HEAD -- packages/setup/package.json
}

case "$MODE" in
  check)
    ;;
  prepare)
    SKIP_LABEL="version bump and build"
    ;;
  publish)
    SKIP_LABEL="npm publish"
    trap restore_manifest EXIT
    ;;
  *)
    echo "usage: $0 <last-tag> <version-or-dist-tag> [check|prepare|publish]" >&2
    exit 2
    ;;
esac

# Use the Control Plane image's inputs, so the Setup embedded in that image has a published npm version.
# shellcheck source=scripts/image-inputs.sh
. "$REPO_ROOT/scripts/image-inputs.sh"

if [ -n "$LAST_TAG" ] && git rev-parse -q --verify "${LAST_TAG}^{commit}" > /dev/null; then
  # shellcheck disable=SC2086 -- a deliberate list of package dirs
  if ! image_inputs_changed "$LAST_TAG" HEAD $CONTROL_PLANE_IMAGE_PACKAGES; then
    if [ "$MODE" = check ]; then
      echo unchanged
      exit 0
    fi
    echo "setup bundle inputs unchanged since ${LAST_TAG} — skipping ${SKIP_LABEL}"
    exit 0
  fi
fi

if [ "$MODE" = check ]; then
  echo changed
  exit 0
fi

if [ "$MODE" = prepare ]; then
  cd "$REPO_ROOT"
  # Build the control plane and its dependency closure once before bundling Setup.
  pnpm --filter "@agentconnect.md/control-plane..." build:package
  cd "$REPO_ROOT/packages/setup"
  pnpm exec json -I -f package.json -e "this.version='$VALUE'"
  pnpm run build:package
  pnpm exec json -I -f package.json -e 'this.dependencies={}'
  exit 0
fi

cd "$REPO_ROOT/packages/setup"
pnpm publish --no-git-checks --ignore-scripts --tag "$VALUE"
