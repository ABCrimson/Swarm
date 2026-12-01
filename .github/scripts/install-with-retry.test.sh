#!/usr/bin/env bash
# Tests install-with-retry.sh against stand-in install commands and a stub
# `sudo`: no network, no apt, no real privilege change.
#
# The properties under test: a stalled attempt is ended at the limit and the
# next attempt runs; a command that always fails makes the script exit
# non-zero after the last attempt; a process that outlives its attempt (a root
# apt-get that ignores the relayed TERM) is killed before the retry; dpkg
# is repaired only between attempts.
#
# Usage: bash .github/scripts/install-with-retry.test.sh   (from the repo root)
# Needs: bash, GNU coreutils (`timeout`, `sleep`).
set -euo pipefail

script="$PWD/.github/scripts/install-with-retry.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

mkdir "$work/bin"
cat >"$work/bin/sudo" <<'STUB'
#!/usr/bin/env bash
# Records its arguments; runs only `kill` for real (the script's group kill).
printf '%s\n' "$*" >>"$STUB_LOG"
if [[ $1 == kill ]]; then exec "$@"; fi
STUB
chmod +x "$work/bin/sudo"

# A stand-in install command: sleeps past the limit while $work/count is below
# $STALL_ATTEMPTS, fails while below $FAIL_ATTEMPTS, then succeeds; with
# LEAK set it also leaves a TERM-proof process in its group.
cat >"$work/install" <<'STUB'
#!/usr/bin/env bash
count=$(($(cat "$STUB_COUNT" 2>/dev/null || echo 0) + 1))
echo "$count" >"$STUB_COUNT"
echo "stand-in install, call $count"
if [[ -n ${LEAK:-} ]]; then
  (trap '' TERM; exec sleep 300) &
  echo $! >>"$STUB_LEAK"
fi
if ((count <= ${STALL_ATTEMPTS:-0})); then sleep 60; fi
if ((count <= ${FAIL_ATTEMPTS:-0})); then exit 3; fi
exit 0
STUB
chmod +x "$work/install"

# run <name> [VAR=value...]: runs the script with the stubs first on PATH and
# short limits; sets $code, leaves the output in $work/out, the sudo calls in
# $work/sudo.log and the number of install calls in $work/count.
run() {
  : >"$work/sudo.log"
  rm -f "$work/count" "$work/leak"
  code=0
  env STUB_LOG="$work/sudo.log" STUB_COUNT="$work/count" STUB_LEAK="$work/leak" \
    PATH="$work/bin:$PATH" ATTEMPT_TIMEOUT=2 KILL_AFTER=1 BACKOFF=0 "${@:2}" \
    bash "$script" "$work/install" >"$work/out" 2>&1 || code=$?
}

check() {
  local name=$1 ok=$2
  if [[ $ok == yes ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name (exit code $code)"
    sed 's/^/     | /' "$work/out" "$work/sudo.log"
    failures=$((failures + 1))
  fi
}

calls() { cat "$work/count" 2>/dev/null || echo 0; }

run first-attempt STALL_ATTEMPTS=0
ok=no
if ((code == 0)) && [[ $(calls) == 1 ]] && ! grep -q '::warning' "$work/out" &&
  ! grep -q dpkg "$work/sudo.log"; then ok=yes; fi
check "a first attempt that succeeds runs once, warns nothing and repairs nothing" "$ok"

run stall STALL_ATTEMPTS=1
ok=no
if ((code == 0)) && [[ $(calls) == 2 ]] &&
  grep -q '::warning title=Install attempt 1 of 3::.*stalled past 2s' "$work/out" &&
  [[ $(grep -c 'dpkg --configure -a' "$work/sudo.log") == 1 ]]; then ok=yes; fi
check "a stalled attempt is ended at the limit, annotated, and the second attempt succeeds" "$ok"

run fail FAIL_ATTEMPTS=1
ok=no
if ((code == 0)) && [[ $(calls) == 2 ]] &&
  grep -q 'failed with exit code 3' "$work/out"; then ok=yes; fi
check "a failed attempt is annotated with its exit code and retried" "$ok"

run always-fails FAIL_ATTEMPTS=99
ok=no
if ((code == 1)) && [[ $(calls) == 3 ]] && grep -q '::error title=Install failed' "$work/out" &&
  [[ $(grep -c 'dpkg --configure -a' "$work/sudo.log") == 2 ]]; then ok=yes; fi
check "a command that always fails exits 1 after three attempts, repairing dpkg only between them" "$ok"

run attempts-env FAIL_ATTEMPTS=99 ATTEMPTS=2
ok=no
if ((code == 1)) && [[ $(calls) == 2 ]]; then ok=yes; fi
check "ATTEMPTS bounds the attempt count" "$ok"

run leak FAIL_ATTEMPTS=1 LEAK=1
leaked=$(head -n1 "$work/leak" 2>/dev/null || true)
ok=no
if ((code == 0)) && [[ -n $leaked ]] && ! kill -0 "$leaked" 2>/dev/null; then ok=yes; fi
check "a process that outlives a failed attempt is killed before the retry" "$ok"
xargs -r kill -KILL <"$work/leak" 2>/dev/null || true

code=0
bash "$script" >"$work/out" 2>&1 || code=$?
ok=no
if ((code == 2)) && grep -q '^usage:' "$work/out"; then ok=yes; fi
check "no command is a usage error" "$ok"

if ((failures)); then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
