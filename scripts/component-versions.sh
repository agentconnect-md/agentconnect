#!/usr/bin/env bash
# Effective per-component image versions for a release tag, on either channel.
#
# A component's effective version is the most recent tag ON THE SAME CHANNEL —
# walking back from the given one (stable vX.Y.Z tags for a stable, prerelease
# vX.Y.Z-rc.N tags for an rc) — whose release actually changed that component's
# build inputs. An unchanged component's inputs are identical between the two
# tags. build.yaml uses this to skip rebuilding unchanged images and reports the
# resulting artifact-version map to configured downstream workflow automation.
#
# The walk never crosses release channels. Stable and RC tag sequences are each
# monotonic in main's history, so consecutive same-channel tags compare one
# release with the previous release seen by that channel.
#
# Usage: component-versions.sh <release-tag vX.Y.Z | vX.Y.Z-rc.N>
# Stdout (GITHUB_OUTPUT-ready): `<component>=<effective tag>` for controlPlane, eeControlPlane, web,
# relay, meetingService, meeting, setup, daemon and computer, plus `previousTag=<tag>` — the channel's
# previous release ('' on its first) that build.yaml's runtime-image legs compare their
# content fingerprints against; the runtime images have no path closure here.
# Requires the full tag list and history (CI: actions/checkout fetch-depth: 0);
# an unknown tag fails loudly rather than guessing. Also requires the root's npm
# dependencies, which parse the lockfile; without them a lockfile change rebuilds everything.
set -euo pipefail

TAG="${1:?usage: component-versions.sh <release-tag>}"
case "$TAG" in
  v[0-9]*) ;;
  *)
    echo "::error::${TAG} is not a vX.Y.Z(-rc.N) release tag" >&2
    exit 1
    ;;
esac
case "$TAG" in
  *-*) CHANNEL=rc ;;
  *) CHANNEL=stable ;;
esac

# shellcheck source=scripts/image-inputs.sh
. "$(dirname "$0")/image-inputs.sh"

# The channel's tags (prerelease tags carry a `-`), oldest → newest. Within one
# channel `sort -V` compares version fields numerically (rc.9 < rc.10), so the
# sorted order is the release order.
TAGS=()
if [ "$CHANNEL" = "stable" ]; then
  FILTER=(grep -v -- -)
else
  FILTER=(grep -- -)
fi
while IFS= read -r t; do
  TAGS+=("$t")
done < <(git tag -l 'v[0-9]*' | "${FILTER[@]}" | sort -V || true)

IDX=-1
for i in "${!TAGS[@]}"; do
  if [ "${TAGS[$i]}" = "$TAG" ]; then
    IDX=$i
  fi
done
if [ "$IDX" -lt 0 ]; then
  echo "::error::${TAG} not found among ${CHANNEL} tags — not a released tag, or tags/history missing (needs fetch-depth: 0)" >&2
  exit 1
fi

# Walk the channel's tags newest → oldest from TAG; the first hop whose release
# changed the component's inputs is its effective version. The channel's very
# first release built everything, so it is the floor.
effective() {
  local packages="$1" i
  for ((i = IDX; i > 0; i--)); do
    # shellcheck disable=SC2086 -- $packages is a deliberate list of package dirs
    if image_inputs_changed "${TAGS[$((i - 1))]}" "${TAGS[$i]}" $packages; then
      echo "${TAGS[$i]}"
      return
    fi
  done
  echo "${TAGS[0]}"
}

printf 'controlPlane=%s\n' "$(effective "$CONTROL_PLANE_IMAGE_PACKAGES")"
printf 'eeControlPlane=%s\n' "$(IMAGE_COMMON_PATHS="$IMAGE_COMMON_PATHS LICENSE.enterprise scripts/ee-license.mjs" effective "$EE_CONTROL_PLANE_IMAGE_PACKAGES")"
printf 'web=%s\n' "$(effective "$WEB_IMAGE_PACKAGES")"
printf 'relay=%s\n' "$(effective "$RELAY_IMAGE_PACKAGES")"
printf 'meetingService=%s\n' "$(effective "$MEETING_SERVICE_IMAGE_PACKAGES")"
printf 'setup=%s\n' "$(effective "$CONTROL_PLANE_IMAGE_PACKAGES")"
printf 'daemon=%s\n' "$(effective "$DAEMON_IMAGE_PACKAGES")"
printf 'computer=%s\n' "$(effective "$COMPUTER_IMAGE_PACKAGES")"
printf 'meeting=%s\n' "$(effective "$MEETING_IMAGE_PACKAGES")"

# The runtime images are decided by content in their build legs, which need only the channel's previous release.
PREVIOUS=""
if [ "$IDX" -gt 0 ]; then
  PREVIOUS="${TAGS[$((IDX - 1))]}"
fi
printf 'previousTag=%s\n' "$PREVIOUS"
