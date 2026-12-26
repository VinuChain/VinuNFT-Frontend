#!/usr/bin/env bash
# Install Chromium and the fonts and libraries it needs on a GitHub runner.
#
# The packages change text widths (Chinese, Japanese, Korean and Thai have no
# font without them), so every run on one runner image must get the same ones:
#
# - Without saved packages, Playwright picks and installs them as usual, but apt
#   reads the Ubuntu archive as it was on the runner image's own date.
# - With saved packages, exactly those are installed, without a network.
#
# CI caches $packages per runner image and Playwright version.
set -euo pipefail
shopt -s nullglob

packages="$HOME/.cache/chromium-packages"
saved=("$packages"/*.deb)

if ((${#saved[@]})); then
    echo "Installing ${#saved[@]} saved packages"
    sudo dpkg --install "${saved[@]}"
else
    if ! [[ ${ImageVersion:-} =~ ^(20[0-9]{6})\. ]]; then
        echo "::error::no date in the runner image version '${ImageVersion:-}'"
        exit 1
    fi
    snapshot="https://snapshot.ubuntu.com/ubuntu/${BASH_REMATCH[1]}T235959Z"
    release=$(. /etc/os-release && echo "$VERSION_CODENAME")
    echo "Installing packages from $snapshot"
    mkdir -p "$packages/partial"
    sudo tee /etc/apt/chromium.sources >/dev/null <<EOF
Types: deb
URIs: $snapshot
Suites: $release $release-updates $release-security
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
    sudo tee /etc/apt/apt.conf.d/99chromium >/dev/null <<EOF
Dir::Etc::sourcelist "/etc/apt/chromium.sources";
Dir::Etc::sourceparts "-";
Dir::Cache::archives "$packages";
APT::Keep-Downloaded-Packages "true";
Acquire::Languages "none";
EOF
    npx playwright install-deps chromium
    sudo chown -R "$USER" "$packages"
    rm -rf "$packages/partial" "$packages/lock"
fi

# Skips the download when the browser cache already holds this version.
npx playwright install chromium
