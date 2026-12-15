#!/bin/bash
# Gives a desktop a system of its own on its volume so `sudo apt install` survives the pod (computer-use.md §3.8); runs as root before the desktop starts.
set -euo pipefail

volume="${1:?usage: seed-system.sh <volume>}"
system="$volume/system"
home="$volume/home"

if [ ! -e "$system/.seeded" ]; then
  # A copy an earlier start did not finish is started over.
  rm -rf "$system"
  mkdir -p "$system"
  started=$(date +%s)
  for dir in usr etc var; do
    cp -a "/$dir" "$system/$dir"
  done
  # The excludes kept the image small; packages a person installs get all their files.
  rm -f "$system/etc/dpkg/dpkg.cfg.d/agentconnect-computer"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$system/.seeded"
  echo "seed-system: copied the image's system in $(($(date +%s) - started))s"
else
  # What the image owns follows the image; everything else is the desktop's own from here on.
  while IFS= read -r path; do
    [ -e "$path" ] || continue
    mkdir -p "$system$(dirname "$path")"
    cp -a "$path" "$system$path"
  done < /opt/agentconnect/image-owned
  # A volume seeded before Chrome gets the target of /opt/google, so installing Chrome there lands on the volume.
  mkdir -p "$system/usr/lib/google"
  # The Chrome that runs is the volume's: /opt/google leads to /usr/lib/google, so its version is the volume's package's.
  image=$(dpkg-query -W -f '${Version}' google-chrome-stable)
  desktop=
  if [ -x "$system/usr/lib/google/chrome/chrome" ]; then
    desktop=$(dpkg-query --admindir="$system/var/lib/dpkg" -W -f '${Version}' google-chrome-stable 2> /dev/null || true)
  fi
  if [ -z "$desktop" ]; then
    echo "seed-system: this desktop's system has no Google Chrome, so it runs the Chromium it was seeded with if it has one; run 'sudo apt update && sudo apt install --reinstall google-chrome-stable' or reset the desktop for the image's Google Chrome $image"
  elif dpkg --compare-versions "$desktop" lt "$image"; then
    echo "seed-system: this desktop's Google Chrome $desktop is older than the image's $image; run 'sudo apt update && sudo apt upgrade' or reset the desktop"
  fi
  # A volume seeded before meetings recorded audio lacks the tools for it (meeting-notetaker.md §4.3).
  if [ ! -x "$system/usr/bin/pulseaudio" ] || [ ! -x "$system/usr/bin/opusenc" ]; then
    echo "seed-system: this desktop's system has no PulseAudio or opusenc, so it cannot join meetings; run 'sudo apt update && sudo apt install pulseaudio pulseaudio-utils opus-tools' or reset the desktop"
  fi
fi

# The home is the user's from its first start; a later start leaves its owner and mode alone.
[ -d "$home" ] || install -d -o computer -g computer -m 0700 "$home"
printf 'computer ALL=(ALL:ALL) NOPASSWD: ALL\n' > "$system/etc/sudoers.d/computer"
chmod 0440 "$system/etc/sudoers.d/computer"
