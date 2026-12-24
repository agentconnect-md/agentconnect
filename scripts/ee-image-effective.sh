#!/usr/bin/env bash
# A public key rotation can change this image without a source change. Check both platform configs.
set -euo pipefail

image="${1:?missing image}"
version="${2:?missing release tag}"
previous="${3-}"
inputs="${4:?missing input fingerprint}"

matching_build() {
  docker buildx imagetools inspect "$image:$1" --format '{{json .Image}}' | jq -er --arg inputs "$inputs" '
    [.["linux/amd64"], (.["linux/arm64"] // .["linux/arm64/v8"])]
    | map(.config.Labels)
    | select(all(.[]; .["io.agentconnect.ee.inputs"] == $inputs))
    | map(.["io.agentconnect.image.version"]) | unique | select(length == 1) | .[0]'
}

# An earlier alias may outlive its original build tag. Rebuild if either reference has changed.
effective="$version"
if [[ -n "$previous" ]] && candidate="$(matching_build "$previous")" &&
   [[ "$candidate" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] &&
   [[ ( "$candidate" == *-rc.* && "$version" == *-rc.* ) || ( "$candidate" != *-* && "$version" != *-* ) ]] &&
   { [[ "$previous" == "$candidate" ]] || [[ "$(matching_build "$candidate")" == "$candidate" ]]; }; then
  effective="$candidate"
fi
printf '%s\n' "$effective"
