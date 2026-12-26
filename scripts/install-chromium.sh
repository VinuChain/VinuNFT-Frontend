#!/usr/bin/env bash
# Install Chromium and the fonts and libraries it needs on a GitHub runner.
#
# The fonts can change test results: Chinese, Japanese, Korean and Thai samples
# measured a different width without them. So runners that start with the same
# packages must end with the same ones:
#
# - Without saved packages, Playwright picks and installs them as usual, but apt
#   reads the Ubuntu archive as it was on the runner image's own date.
# - With saved packages, exactly those are installed, and none is downloaded.
#
# The saved ones are only what the first runner lacked, so they fit no runner
# that started with other packages. CI's cache key for $saved therefore has a
# hash of the packages installed at the start.
set -euo pipefail
shopt -s nullglob

saved="$HOME/.cache/chromium-packages"
list=SHA256SUMS

# The list is written last and ends with its own length, so a folder that was
# only partly restored, or a list that was cut short, never counts as saved.
# "0 packages" is valid: a runner image can already have all of them.
saved_is_complete() {
    local count
    [[ -f $saved/$list ]] || return 1
    count=$(grep -c '\.deb$' "$saved/$list" || true)
    [[ $(tail -n 1 "$saved/$list") == "# complete: $count packages" ]] || return 1
    ((count == 0)) || (cd "$saved" && sha256sum --check --strict --quiet "$list")
}

install_saved() {
    local names debs=()
    names=$(awk '/\.deb$/ { print $2 }' "$saved/$list")
    [[ -z $names ]] || mapfile -t debs <<<"$names"
    if [[ $(tail -n 1 "$saved/$list") != "# complete: ${#debs[@]} packages" ]]; then
        echo "::error::read ${#debs[@]} saved packages, not the number in $list"
        exit 1
    fi
    echo "Installing ${#debs[@]} saved packages"
    ((${#debs[@]} == 0)) || (cd "$saved" && sudo dpkg --install "${debs[@]}")
}

install_fresh() {
    local snapshot release debs
    if ! [[ ${ImageVersion:-} =~ ^(20[0-9]{6})\. ]]; then
        echo "::error::no date in the runner image version '${ImageVersion:-}'"
        exit 1
    fi
    snapshot="https://snapshot.ubuntu.com/ubuntu/${BASH_REMATCH[1]}T235959Z"
    release=$(. /etc/os-release && echo "$VERSION_CODENAME")
    echo "Installing packages from $snapshot"

    # Settings and files of our own, gone again when the script ends.
    trap 'sudo rm -rf /etc/apt/apt.conf.d/99chromium /etc/apt/chromium.sources /var/cache/apt/chromium' EXIT
    # apt downloads as the user _apt, which cannot reach the home directory.
    sudo install -d /var/cache/apt/chromium/{lists,archives}
    sudo install -d -o _apt -m 700 /var/cache/apt/chromium/{lists,archives}/partial
    sudo tee /etc/apt/chromium.sources >/dev/null <<EOF
Types: deb
URIs: $snapshot
Suites: $release $release-updates $release-security
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
    # Error-Mode: by default apt only warns about an index it cannot load, and
    # would go on with other versions.
    sudo tee /etc/apt/apt.conf.d/99chromium >/dev/null <<EOF
Dir::Etc::sourcelist "/etc/apt/chromium.sources";
Dir::Etc::sourceparts "-";
Dir::State::lists "/var/cache/apt/chromium/lists";
Dir::Cache "/var/cache/apt/chromium";
APT::Keep-Downloaded-Packages "true";
APT::Update::Error-Mode "any";
Acquire::Languages "none";
EOF
    npx playwright install-deps chromium

    rm -rf "$saved"
    mkdir -p "$saved"
    debs=(/var/cache/apt/chromium/archives/*.deb)
    if ((${#debs[@]})); then
        cp "${debs[@]}" "$saved"
        (cd "$saved" && sha256sum -- *.deb >"$list")
    fi
    echo "# complete: ${#debs[@]} packages" >>"$saved/$list"
}

if saved_is_complete; then
    install_saved
else
    install_fresh
fi

# Downloads nothing when the browser cache already holds this version.
npx playwright install chromium
