#!/usr/bin/env bash
# Bootstraps a bare ubuntu job container: the baseline packages that make
# actions/checkout produce a real git work tree, extra packages from $PACKAGES,
# and the GitHub CLI when $INSTALL_GH is "true". Runs as root only. Every
# apt-get call goes through the bounded retry in .github/scripts.
#
# Env:   PACKAGES     space-separated extra apt packages (default none)
#        INSTALL_GH   "true" installs gh from GitHub's apt repository
# Needs: bash, apt-get, dpkg, coreutils (GNU, or the uutils that Ubuntu 26.10
#        ships); GITHUB_ENV, GITHUB_WORKSPACE and GITHUB_ACTION_PATH set by the
#        runner.
set -euo pipefail

if ((EUID != 0)); then
  echo "::error title=ubuntu-container::needs root; it is for job containers, not for a runner VM"
  exit 1
fi

retry="$GITHUB_ACTION_PATH/../../scripts/install-with-retry.sh"
keyring=/etc/apt/keyrings/githubcli-archive-keyring.gpg
# sha256 of GitHub's published apt signing key (Last-Modified 2026-11-27). A
# rotation fails the job here instead of installing under an unknown key.
keyring_sha256=6084d5d7bd8e288441e0e94fc6275570895da18e6751f70f057485dc2d1a811b

# Later steps' apt-get calls (Playwright's among them) must not prompt.
echo "DEBIAN_FRONTEND=noninteractive" >>"$GITHUB_ENV"
export DEBIAN_FRONTEND=noninteractive

# Word-split on purpose, across lines too (-d '' reads to the end of input);
# each token must look like a package name so the input cannot smuggle in an
# apt option.
read -r -d '' -a extra <<<"${PACKAGES:-}" || true
for pkg in ${extra[@]+"${extra[@]}"}; do
  if [[ ! $pkg =~ ^[a-z0-9][a-z0-9.+-]*$ ]]; then
    echo "::error title=ubuntu-container::invalid package name '${pkg}'"
    exit 1
  fi
done

# Dead connections fail in 30 s instead of the 120 s default, and a failed
# download is retried 5 times inside apt. The drop-in also reaches the apt-get
# calls later steps make (Playwright's install runs `sh -c "apt-get update &&
# apt-get install ..."`, which reads /etc/apt/apt.conf.d).
cat >/etc/apt/apt.conf.d/80-ci-network <<'APTCONF'
Acquire::Retries "5";
Acquire::http::Timeout "30";
Acquire::https::Timeout "30";
APTCONF

# libatomic1: the pinned Node nightly links libatomic.so.1, which the bare image
# lacks (without it `node --version` exits 127).

# The release and Rust package sets are several hundred packages: 600 s for the
# whole install, stalls caught by the script's own stall window.
DEADLINE=600 bash "$retry" sh -c \
  'apt-get update && apt-get install -y --no-install-recommends "$@"' sh \
  ca-certificates curl git xz-utils zstd libatomic1 ${extra[@]+"${extra[@]}"}

gh_version=
if [[ ${INSTALL_GH:-false} == true ]]; then
  # From GitHub's repository: Ubuntu 26.10 ships gh 2.46.0, which has no
  # `gh attestation`.
  key=$(mktemp)
  curl --proto '=https' --tlsv1.2 -fsSL --retry 3 \
    -o "$key" https://cli.github.com/packages/githubcli-archive-keyring.gpg
  actual=$(sha256sum "$key")
  actual=${actual%% *}
  if [[ $actual != "$keyring_sha256" ]]; then
    echo "::error title=ubuntu-container::the GitHub CLI apt key changed (sha256 ${actual}); it rotated, so update keyring_sha256 in bootstrap.sh after checking the new key"
    exit 1
  fi
  install -d -m 0755 /etc/apt/keyrings
  install -m 0644 "$key" "$keyring"
  rm -f "$key"
  cat >/etc/apt/sources.list.d/github-cli.sources <<SOURCES
Types: deb
URIs: https://cli.github.com/packages
Suites: stable
Components: main
Architectures: $(dpkg --print-architecture)
Signed-By: ${keyring}
SOURCES
  DEADLINE=300 bash "$retry" sh -c \
    'apt-get update && apt-get install -y --no-install-recommends gh'
  gh --version
  gh_version=" + gh"
fi

# The checkout can be owned by another uid than root, and git refuses such a
# tree without this.
git config --system --add safe.directory "$GITHUB_WORKSPACE"

summary="ca-certificates curl git xz-utils zstd libatomic1"
if ((${#extra[@]})); then summary+=" ${extra[*]}"; fi
echo "ubuntu-container: installed ${summary}${gh_version} in ${SECONDS}s"
