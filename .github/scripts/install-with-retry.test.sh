#!/usr/bin/env bash
# Tests install-with-retry.sh against stand-in install commands and stub `sudo`
# and `dpkg` commands: no network, no apt, no privilege change, and no root
# needed. Every window (stall, deadline, lock wait, poll) is shortened through
# its env variable, so the whole file runs in well under a minute.
#
# The properties under test: a silent attempt is ended at the stall window while
# one that keeps printing is not; a failed attempt is retried and a command that
# always fails exits 1; a process that outlives its attempt in another session
# and holds a lock file is gone before the next attempt starts; the overall
# deadline and the minimum attempt budget hold; a lock held by a foreign process
# is waited for and, if never released, fails with the lock as the reason; a
# failing `dpkg --configure -a` fails the step; a lock error in the output is
# named as one; as root (ELEVATE set empty) `kill` and `dpkg` run without sudo,
# and otherwise through the ELEVATE prefix with one SIGKILL call; SIGINT or
# SIGTERM mid-attempt kills what the attempt started and exits 130 or 143, a
# signal that lands after the attempt is forked but before the script records
# its pid kills it too, and a second signal during that cleanup neither cuts it
# short nor changes the exit code.
#
# Usage: bash .github/scripts/install-with-retry.test.sh   (from the repo root)
#        SCRIPT_UNDER_TEST=<file> bash ...   tests another copy of the script
# Needs: bash, coreutils (GNU, or the uutils that Ubuntu 26.10 ships), util-linux (`flock`, `setsid`), perl, a Linux /proc.
set -euo pipefail

script=${SCRIPT_UNDER_TEST:-$PWD/.github/scripts/install-with-retry.sh}
work=$(mktemp -d)
failures=0
unset ELEVATE

mkdir "$work/bin"
cat >"$work/bin/sudo" <<'STUB'
#!/usr/bin/env bash
# Records its arguments; with SUDO_DENY set it then fails, as sudo without a
# password would. With SUDO_GATE set, a `kill -STOP` (the first step of ending
# an attempt) creates $SUDO_GATE.entered and holds the script there until
# $SUDO_GATE.go exists, for at most 10 s. Otherwise runs `kill` through bash's
# builtin (the PATH has no privilege to add) and anything else (dpkg) as the
# stub on PATH.
printf '%s\n' "$*" >>"$STUB_LOG"
if [[ -n ${SUDO_DENY:-} ]]; then exit 1; fi
if [[ -n ${SUDO_GATE:-} && $1 == kill && $2 == -STOP ]]; then
  : >"$SUDO_GATE.entered"
  for ((i = 0; i < 200; i++)); do [[ -e $SUDO_GATE.go ]] && break; sleep 0.05; done
fi
if [[ $1 == kill ]]; then exec bash -c 'kill "$@"' _ "${@:2}"; fi
exec "$@"
STUB
cat >"$work/bin/dpkg" <<'STUB'
#!/usr/bin/env bash
# Records its arguments; fails when DPKG_FAIL is set.
printf '%s\n' "$*" >>"$STUB_DPKG_LOG"
if [[ -n ${DPKG_FAIL:-} ]]; then exit 1; fi
STUB
chmod +x "$work/bin/sudo" "$work/bin/dpkg"

# A stand-in install command. Per call $count, it:
#   - records whether the pid in $STUB_LEAK is still running (not a zombie),
#   - on call 1 with LEAK set, starts a process in a new session that holds
#     $LEAK_LOCK and stays up (LEAK=intermediate starts it from a subshell that
#     exits at once), and returns as soon as the holder has the lock,
#   - prints a lock error and exits 100 while $count <= LOCK_MSG_ATTEMPTS,
#   - stays silent for 300 s while $count <= SILENT_ATTEMPTS,
#   - prints a line a second for STEADY_SECS while $count <= STEADY_ATTEMPTS,
#   - prints BURST numbered lines in quick bursts while the script polls,
#   - prints forever when FOREVER is set,
#   - exits 3 while $count <= FAIL_ATTEMPTS, then exits 0.
cat >"$work/install" <<'STUB'
#!/usr/bin/env bash
count=$(($(cat "$STUB_COUNT" 2>/dev/null || echo 0) + 1))
echo "$count" >"$STUB_COUNT"
echo "stand-in install, call $count"
if [[ -s $STUB_LEAK ]]; then
  line=$(cat "/proc/$(head -n1 "$STUB_LEAK")/stat" 2>/dev/null || true)
  rest=${line##*) }
  if [[ -n $line && ${rest%% *} != Z ]]; then echo alive >>"$STUB_SEEN"; else echo gone >>"$STUB_SEEN"; fi
fi
leak_child() {
  setsid perl -e 'open(my $p, ">>", $ARGV[0]); print $p "$$\n"; close $p; open(my $f, ">", $ARGV[1]); flock($f, 2); sleep 300' "$STUB_LEAK" "$LEAK_LOCK"
}
if [[ -n ${LEAK:-} ]] && ((count == 1)); then
  if [[ $LEAK == intermediate ]]; then ( leak_child & ); else leak_child & fi
  # Return as soon as the holder has the lock, not after a fixed wait.
  until [[ -s $STUB_LEAK ]] && ! flock -n "$LEAK_LOCK" true; do sleep 0.05; done
fi
if ((count <= ${LOCK_MSG_ATTEMPTS:-0})); then
  echo "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1 (apt-get)"
  exit 100
fi
if ((count <= ${SILENT_ATTEMPTS:-0})); then sleep 300; fi
if ((count <= ${STEADY_ATTEMPTS:-0})); then
  for ((i = 0; i < ${STEADY_SECS:-7}; i++)); do echo "tick $i"; sleep 1; done
fi
if [[ -n ${BURST:-} ]]; then
  for ((i = 0; i < BURST; i++)); do echo "line $i"; if ((i % 100 == 99)); then sleep 0.05; fi; done
fi
if [[ -n ${FOREVER:-} ]]; then while :; do echo "forever"; sleep 0.2; done; fi
if ((count <= ${FAIL_ATTEMPTS:-0})); then exit 3; fi
exit 0
STUB
chmod +x "$work/install"

# Runs its arguments in a new session with INT and TERM at their defaults.
cat >"$work/fresh-session" <<'STUB'
#!/usr/bin/env perl
use POSIX ();
POSIX::setsid();
$SIG{$_} = "DEFAULT" for qw(INT TERM);
exec @ARGV or die "exec: $!\n";
STUB
chmod +x "$work/fresh-session"

# Sourced through BASH_ENV by the script under test: just before the script
# runs `leader=$!`, which records the attempt it has just forked, the script
# sends itself $AT_FORK_SIGNAL, so the signal lands in the window between the
# fork and that record. Only the script reads it: BASH_ENV is unset for its
# children.
cat >"$work/at-fork.bash" <<'HOOK'
unset BASH_ENV
set -o functrace
trap 'if [[ $BASH_COMMAND == "leader=\$!" ]]; then trap - DEBUG; kill "-$AT_FORK_SIGNAL" "$$"; fi' DEBUG
HOOK

# run <name> [VAR=value...]: runs the script with the stubs first on PATH and
# short windows; sets $code and $took (seconds), leaves the output in
# $work/out, the sudo calls in $work/sudo.log, the dpkg calls in
# $work/dpkg.log, the install calls in $work/count and the leaked pid's state
# at each later call in $work/seen. Every case gets its own lock file, or the
# one in $HOLD_LOCK. ELEVATE is sudo unless the case sets it, or sets
# NO_ELEVATE=1 to leave it unset.
run() {
  start_case "$@"
  local started=$SECONDS
  env "${case_env[@]}" bash "$script" "$work/install" >"$work/out" 2>&1 || code=$?
  took=$((SECONDS - started))
}

# start_case <name> [VAR=value...]: resets the per-case files, sets $code to 0
# and case_env to the `env` arguments of the run.
start_case() {
  case_no=$((case_no + 1))
  lockfile=${HOLD_LOCK:-$work/lock.$case_no}
  : >"$work/sudo.log"
  : >"$work/dpkg.log"
  rm -f "$work/count" "$work/leak" "$work/seen"
  : >"$work/leak"
  case_env=(ELEVATE=sudo)
  if [[ -n ${NO_ELEVATE:-} ]]; then case_env=(-u ELEVATE); fi
  case_env+=(STUB_LOG="$work/sudo.log" STUB_DPKG_LOG="$work/dpkg.log"
    STUB_COUNT="$work/count" STUB_LEAK="$work/leak" STUB_SEEN="$work/seen"
    LEAK_LOCK="$lockfile" LOCK_FILES="$lockfile" PATH="$work/bin:$PATH"
    POLL=0.2 STALL_WINDOW=2 DEADLINE=60 MIN_ATTEMPT=2 KILL_WAIT=3 CLEANUP_PAD=1
    BACKOFF=0 LOCK_WAIT=3 "${@:2}")
  code=0
}

# wait_file <-e|-s> <file>: polls up to 10 s for `test <op> <file>`; fails if
# it never holds.
wait_file() {
  local i
  for ((i = 0; i < 200; i++)); do
    test "$1" "$2" && return 0
    sleep 0.05
  done
  return 1
}

# kill_session <sid>: SIGKILLs every process still in session <sid> and sets
# $session_left to how many of them were running (not zombies).
kill_session() {
  local f line pid
  local -a fld
  session_left=0
  for f in /proc/[0-9]*/stat; do
    line=
    { read -r line <"$f"; } 2>/dev/null || continue
    read -ra fld <<<"${line##*) }"
    pid=${f#/proc/}
    if [[ ${fld[3]-} == "$1" ]]; then
      if [[ ${fld[0]} != Z ]]; then session_left=$((session_left + 1)); fi
      kill -KILL "${pid%/stat}" 2>/dev/null || true
    fi
  done
}

# run_signalled <name> <signal> [<second signal>] [VAR=value...]: runs the
# script like `run` on an attempt that leaks a lock holder into a new session
# and then stays silent, and sends <signal> to the script once the holder is
# up. With a second signal, the stub sudo holds the script at the first
# `kill -STOP` of its cleanup, the second signal is sent there, and only then
# is the cleanup let go. With AT_FORK=1 the script sends <signal> to itself
# instead, through the at-fork.bash hook, as the attempt is forked. The script
# runs in a session of its own with INT and TERM at their defaults: a
# background job of a non-interactive shell starts with INT ignored, which the
# script could not trap. Whatever a broken script leaves running in that
# session is counted in $session_left and killed afterwards.
run_signalled() {
  local name=$1 first=$2 second='' pid
  shift 2
  if [[ ${1-} == INT || ${1-} == TERM ]]; then
    second=$1
    shift
  fi
  start_case "$name" LEAK=1 SILENT_ATTEMPTS=1 STALL_WINDOW=30 "$@"
  rm -f "$work/gate.entered" "$work/gate.go"
  if [[ -n $second ]]; then case_env+=(SUDO_GATE="$work/gate"); fi
  if [[ -n ${AT_FORK:-} ]]; then case_env+=(BASH_ENV="$work/at-fork.bash" AT_FORK_SIGNAL="$first"); fi
  local started=$SECONDS
  env "${case_env[@]}" "$work/fresh-session" bash "$script" "$work/install" >"$work/out" 2>&1 &
  pid=$!
  if [[ -z ${AT_FORK:-} ]] && wait_file -s "$work/leak"; then
    kill "-$first" "$pid" 2>/dev/null || true
    if [[ -n $second ]] && wait_file -e "$work/gate.entered"; then
      kill "-$second" "$pid" 2>/dev/null || true
      : >"$work/gate.go"
    fi
  fi
  wait "$pid" || code=$?
  took=$((SECONDS - started))
  kill_session "$pid"
}

check() {
  local name=$1 ok=$2
  if [[ $ok == yes ]]; then
    echo "ok   $name"
  else
    echo "FAIL $name (exit code $code, ${took:-?}s)"
    sed 's/^/     | /' "$work/out" "$work/sudo.log" "$work/dpkg.log"
    failures=$((failures + 1))
  fi
  # What a case started must not outlive it.
  kill_leaks
  stop_holder
}

calls() { cat "$work/count" 2>/dev/null || echo 0; }
count_lines() { grep -c -x -e "$1" "$2" || true; }
out_has() { grep -q -e "$1" "$work/out"; }
kill_leaks() { xargs -r kill -KILL <"$work/leak" 2>/dev/null || true; : >"$work/leak"; }

# holder <seconds>: starts one perl process that takes a flock on a fresh lock
# file and sleeps, so /proc/locks names its pid and killing that pid releases
# the lock. `flock FILE sleep` would leave a child holding the descriptor, and
# `flock FD` takes the lock in a short-lived process.
holder() {
  held_no=$((held_no + 1))
  HOLD_LOCK=$work/lock.held$held_no
  perl -e 'open(my $f, ">", $ARGV[0]) or die; flock($f, 2) or die; sleep $ARGV[1]' "$HOLD_LOCK" "$1" &
  holder_pid=$!
  until ! flock -n "$HOLD_LOCK" true; do sleep 0.1; done
}
stop_holder() {
  if [[ -n ${holder_pid:-} ]]; then
    kill "$holder_pid" 2>/dev/null || true
    wait "$holder_pid" 2>/dev/null || true
    holder_pid=
  fi
  HOLD_LOCK=
}
case_no=0 held_no=0 holder_pid='' HOLD_LOCK=''
trap 'kill_leaks; stop_holder; rm -rf "$work"' EXIT

# 1
run first-attempt
ok=no
if ((code == 0)) && [[ $(calls) == 1 ]] && ! out_has '::warning' &&
  [[ ! -s $work/dpkg.log && ! -s $work/sudo.log ]]; then ok=yes; fi
check "a first attempt that succeeds runs once, warns nothing and repairs nothing" "$ok"

# 2
run silent SILENT_ATTEMPTS=1
ok=no
if ((code == 0)) && [[ $(calls) == 2 ]] &&
  out_has '::warning title=Install attempt 1 of 3::.*printed nothing for 2s' &&
  [[ $(count_lines '--configure -a' "$work/dpkg.log") == 1 ]]; then ok=yes; fi
check "a silent attempt is ended at the stall window and the retry succeeds" "$ok"

# 3
run steady STEADY_ATTEMPTS=1 STALL_WINDOW=4 STEADY_SECS=7
ok=no
if ((code == 0)) && [[ $(calls) == 1 ]] && ((took >= 6)) && ! out_has '::warning' &&
  out_has 'tick 6'; then ok=yes; fi
check "a slow attempt that prints steadily for longer than the stall window is not killed and succeeds in one attempt" "$ok"

run burst BURST=4000
ok=no
if ((code == 0)) && [[ $(grep -c '^line ' "$work/out") == 4000 ]] &&
  [[ $(grep '^line ' "$work/out" | sort -u | wc -l) == 4000 ]]; then ok=yes; fi
check "streamed output has no duplicated and no missing lines" "$ok"

# 4
run fail FAIL_ATTEMPTS=1
ok=no
if ((code == 0)) && [[ $(calls) == 2 ]] && out_has 'failed with exit code 3'; then ok=yes; fi
check "a failed attempt is annotated with its exit code and retried" "$ok"

run always-fails FAIL_ATTEMPTS=99
ok=no
if ((code == 1)) && [[ $(calls) == 3 ]] && out_has '::error title=Install failed' &&
  [[ $(count_lines '--configure -a' "$work/dpkg.log") == 2 ]]; then ok=yes; fi
check "a command that always fails exits 1 after three attempts, repairing dpkg only between them" "$ok"

run attempts-env FAIL_ATTEMPTS=99 ATTEMPTS=2
ok=no
if ((code == 1)) && [[ $(calls) == 2 ]]; then ok=yes; fi
check "ATTEMPTS bounds the attempt count" "$ok"

# 5
# leak_gone: the first pid in $work/leak is gone or a zombie.
leak_gone() {
  local pid line rest
  pid=$(head -n1 "$work/leak" 2>/dev/null) || return 1
  [[ -n $pid ]] || return 1
  line=$(cat "/proc/${pid}/stat" 2>/dev/null) || return 0
  rest=${line##*) }
  [[ ${rest%% *} == Z ]]
}

run leak LEAK=1 FAIL_ATTEMPTS=1 STALL_WINDOW=5
ok=no
if ((code == 0)) && [[ $(calls) == 2 ]] && [[ $(cat "$work/seen" 2>/dev/null) == gone ]] &&
  ! out_has 'did not start'; then ok=yes; fi
check "a child in a new session holding a lock is gone before attempt 2 starts" "$ok"

run intermediate LEAK=intermediate FAIL_ATTEMPTS=1 STALL_WINDOW=5
ok=no
if ((code == 0)) && [[ $(calls) == 2 ]] && [[ $(cat "$work/seen" 2>/dev/null) == gone ]] &&
  ! out_has 'Install lock'; then ok=yes; fi
check "an intermediate that exits at once leaves no lock holder behind, and the retry does not blame a foreign process" "$ok"

run success-leak LEAK=1 STALL_WINDOW=5
ok=no
if ((code == 0)) && [[ $(calls) == 1 ]] && leak_gone && ((took <= 10)); then ok=yes; fi
check "a successful attempt's leftover child in a new session is gone after the script returns, without waiting for it" "$ok"

# 6
run deadline FOREVER=1 STALL_WINDOW=60 DEADLINE=8 KILL_WAIT=2 CLEANUP_PAD=1 MIN_ATTEMPT=4
ok=no
if ((code == 1)) && [[ $(calls) == 1 ]] && ((took <= 11)) && ((took >= 4)) &&
  out_has 'reached the 8s deadline' && out_has 'not starting attempt 2 of 3'; then ok=yes; fi
check "the overall deadline ends a chatty attempt in time and no attempt starts below MIN_ATTEMPT" "$ok"

run no-budget DEADLINE=3 MIN_ATTEMPT=10
ok=no
if ((code == 1)) && [[ $(calls) == 0 ]] && out_has 'not starting attempt 1 of 3'; then ok=yes; fi
check "no attempt starts without the MIN_ATTEMPT budget" "$ok"

# 7
holder 3
run foreign-lock-released FAIL_ATTEMPTS=1 LOCK_WAIT=10
ok=no
if ((code == 0)) && [[ $(calls) == 2 ]] &&
  out_has "::warning title=Install lock::pid ${holder_pid} (perl) holds .*did not start; waiting up to" &&
  ((took >= 2)); then ok=yes; fi
check "a lock held by a foreign process makes the retry warn and wait, then proceed when it is released" "$ok"

holder 30
run foreign-lock-held FAIL_ATTEMPTS=1 LOCK_WAIT=2
ok=no
if ((code == 1)) && [[ $(calls) == 1 ]] && out_has '::error title=Install lock::.*still held by pid' &&
  ((took <= 8)); then ok=yes; fi
check "a lock that is never released fails with the lock as the reason within LOCK_WAIT" "$ok"

# 8
run dpkg-fails FAIL_ATTEMPTS=1 DPKG_FAIL=1
ok=no
if ((code == 1)) && [[ $(calls) == 1 ]] && out_has 'dpkg --configure -a failed'; then ok=yes; fi
check "a failing dpkg --configure -a fails the step with that reason" "$ok"

# 9
run lock-error LOCK_MSG_ATTEMPTS=1
ok=no
if ((code == 0)) && [[ $(calls) == 2 ]] &&
  out_has '::warning title=Install attempt 1 of 3::.*hit an apt or dpkg lock error (exit code 100)'; then ok=yes; fi
check "a lock error in an attempt's output is reported as a lock error" "$ok"

# 10
run root-path ELEVATE= SUDO_DENY=1 LEAK=1 FAIL_ATTEMPTS=1 STALL_WINDOW=5
ok=no
if ((code == 0)) && [[ $(cat "$work/seen" 2>/dev/null) == gone ]] && [[ ! -s $work/sudo.log ]] &&
  [[ $(count_lines '--configure -a' "$work/dpkg.log") == 1 ]]; then ok=yes; fi
check "as root (empty ELEVATE) kill and dpkg run directly, sudo is never called" "$ok"

run sudo-path LEAK=1 FAIL_ATTEMPTS=1 STALL_WINDOW=5
ok=no
if ((code == 0)) && [[ $(cat "$work/seen" 2>/dev/null) == gone ]] &&
  [[ $(grep -c '^kill -KILL ' "$work/sudo.log") == 1 ]] && grep -q '^kill -STOP ' "$work/sudo.log" &&
  [[ $(count_lines 'dpkg --configure -a' "$work/sudo.log") == 1 ]] &&
  [[ $(count_lines '--configure -a' "$work/dpkg.log") == 1 ]]; then ok=yes; fi
check "with ELEVATE=sudo the attempt is stopped, killed in one sudo call, and dpkg runs through sudo" "$ok"

NO_ELEVATE=1 run default-prefix FAIL_ATTEMPTS=1
ok=no
if ((code == 0)) && [[ $(count_lines '--configure -a' "$work/dpkg.log") == 1 ]]; then
  if ((EUID == 0)); then
    [[ ! -s $work/sudo.log ]] && ok=yes
  else
    [[ $(count_lines 'dpkg --configure -a' "$work/sudo.log") == 1 ]] && ok=yes
  fi
fi
check "with ELEVATE unset sudo is used only when not root" "$ok"

# 11
code=0
took=0
bash "$script" >"$work/out" 2>&1 || code=$?
ok=no
if ((code == 2)) && out_has '^usage:'; then ok=yes; fi
check "no command is a usage error" "$ok"

# 12
# cleaned_up: one attempt ran, the leaked holder is gone and the cleanup reached
# its single SIGKILL call.
cleaned_up() {
  [[ $(calls) == 1 ]] && leak_gone && [[ $(grep -c '^kill -KILL ' "$work/sudo.log") == 1 ]]
}

run_signalled sigint INT
ok=no
if ((code == 130)) && cleaned_up; then ok=yes; fi
check "SIGINT mid-attempt kills what the attempt started and exits 130" "$ok"

run_signalled sigterm TERM
ok=no
if ((code == 143)) && cleaned_up; then ok=yes; fi
check "SIGTERM mid-attempt kills what the attempt started and exits 143" "$ok"

run_signalled second-signal INT TERM
ok=no
if ((code == 130)) && [[ -e $work/gate.entered ]] && cleaned_up; then ok=yes; fi
check "a SIGTERM during the cleanup after a SIGINT neither cuts the cleanup short nor changes the exit code" "$ok"

# The attempt may not have run the install yet when the signal lands, so the
# install is not required to have run, only to leave nothing behind: one
# SIGKILL call, nothing left running in the script's session, and no leaked
# holder (if the install got that far).
AT_FORK=1 run_signalled at-fork TERM
ok=no
if ((code == 143)) && ((session_left == 0)) && [[ $(grep -c '^kill -KILL ' "$work/sudo.log") == 1 ]] &&
  { [[ ! -s $work/leak ]] || leak_gone; }; then ok=yes; fi
check "a SIGTERM between the attempt's fork and the script recording its pid kills the attempt and exits 143" "$ok"

if ((failures)); then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
