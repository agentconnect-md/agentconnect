#!/bin/sh
# Which inputs can change each published image; sourced by component-versions.sh and publish-setup-if-changed.sh.

# The complete workspace closure each image installs; image-inputs.test.mjs checks it against packages/*/package.json.
CONTROL_PLANE_IMAGE_PACKAGES="packages/control-plane packages/setup packages/protocol packages/observability packages/k8s-client packages/object-store packages/connection packages/message"
EE_CONTROL_PLANE_IMAGE_PACKAGES="$CONTROL_PLANE_IMAGE_PACKAGES packages/ee-control-plane"
WEB_IMAGE_PACKAGES="packages/web packages/protocol"
RELAY_IMAGE_PACKAGES="packages/relay packages/activation-policy packages/message packages/protocol packages/connection packages/observability"
MEETING_SERVICE_IMAGE_PACKAGES="packages/meeting-service packages/protocol packages/connection packages/observability packages/k8s-client packages/object-store"
DAEMON_IMAGE_PACKAGES="packages/daemon packages/activation-policy packages/message packages/protocol packages/connection packages/observability packages/k8s-client packages/object-store packages/meeting"
COMPUTER_IMAGE_PACKAGES="packages/computer packages/protocol packages/connection packages/meeting"
MEETING_IMAGE_PACKAGES="packages/meeting packages/protocol packages/connection"

# Files that reach every image whole; of scripts/, only the root `prepare` hook can run during an image's install.
IMAGE_COMMON_PATHS="docker/Dockerfile docker-bake.hcl .dockerignore .npmrc .pnpmfile.mjs pnpm-workspace.yaml tsconfig.base.json patches scripts/setup-hooks.sh"

# image_inputs_changed <base-rev> <head-rev> <package-dir>...: succeeds when the images built from the two may differ.
image_inputs_changed() {
  _base="$1"
  _head="$2"
  shift 2
  # A failed diff counts as changed, because a needless rebuild is safe and a stale image is not.
  # shellcheck disable=SC2086 -- a deliberate pathspec list
  git diff --quiet "$_base" "$_head" -- "$@" $IMAGE_COMMON_PATHS || return 0
  # The lockfile and root manifest are shared by every package, so only the parts these packages install count.
  if git diff --quiet "$_base" "$_head" -- pnpm-lock.yaml package.json; then return 1; fi
  _verdict=$(node "$(git rev-parse --show-toplevel)/scripts/install-inputs-changed.mjs" "$_base" "$_head" "$@") || return 0
  [ "$_verdict" != unchanged ]
}
