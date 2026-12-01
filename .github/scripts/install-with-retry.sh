#!/usr/bin/env bash
# Runs an install command that can stall on a package mirror under a bounded
# retry, so a stalled attempt costs minutes instead of the job's timeout.
#
# - Each attempt runs under GNU `timeout` (TERM at the limit, KILL after the
#   grace). `timeout` makes the attempt its own process group.
# - A failed or stalled attempt gets a `::warning::` annotation, then its whole
#   process group is killed through sudo: a root apt-get that outlived the TERM
#   (the attempt reaches apt through `sudo`, and sudo relays TERM to the command
#   it started but not to that command's children) would otherwise hold the dpkg
#   lock and wedge the next attempt.
# - `sudo dpkg --configure -a` then finishes any interrupted unpack before the
#   retry. apt keeps the .deb files it already downloaded, so a retry resumes.
# - After the last failed attempt the script exits non-zero.
#
# Usage: install-with-retry.sh <command> [args...]
# Env:   ATTEMPTS         attempts before giving up (default 3)
#        ATTEMPT_TIMEOUT  seconds one attempt may run before TERM (default 240)
#        KILL_AFTER       seconds between TERM and KILL (default 15)
#        BACKOFF          seconds to wait before a retry (default 5)
# Needs: bash, GNU coreutils `timeout`, sudo, dpkg.
set -euo pipefail

if (($# == 0)); then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi

attempts=${ATTEMPTS:-3}
limit=${ATTEMPT_TIMEOUT:-240}
grace=${KILL_AFTER:-15}
backoff=${BACKOFF:-5}

for ((attempt = 1; attempt <= attempts; attempt++)); do
  echo "::group::Attempt ${attempt} of ${attempts} (limit ${limit}s): $*"
  # In the background so $! is the pid of `timeout`, which leads the attempt's
  # process group; `wait` returns its status (124 on a timeout, 137 on a KILL).
  timeout --kill-after="${grace}s" "${limit}s" "$@" &
  leader=$!
  status=0
  wait "$leader" || status=$?
  echo "::endgroup::"
  if ((status == 0)); then
    exit 0
  fi

  case $status in
    124 | 137) why="stalled past ${limit}s" ;;
    *) why="failed with exit code ${status}" ;;
  esac
  echo "::warning title=Install attempt ${attempt} of ${attempts}::${*:1:4} ${why}"

  # Whatever survived the attempt (ESRCH when nothing did) must not hold a lock.
  sudo kill -KILL -- "-${leader}" 2>/dev/null || true
  if ((attempt < attempts)); then
    sudo dpkg --configure -a || echo "::warning::dpkg --configure -a failed; retrying anyway"
    sleep "$backoff"
  fi
done

echo "::error title=Install failed::${*:1:4} failed ${attempts} attempts" >&2
exit 1
