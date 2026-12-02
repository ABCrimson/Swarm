#!/usr/bin/env bash
# Runs an install command that can stall on a package mirror under a bounded
# retry, so a stalled attempt costs minutes instead of the job's timeout.
# Three callers: the e2e job's Playwright browser install (Playwright runs
# `sh -c "apt-get update && apt-get install ..."` itself, with no sudo as root in
# the job container and `sudo -- sh -c ...` outside one), the container
# bootstrap action (.github/actions/ubuntu-container), and the release's Linux
# leg, which swaps uutils for GNU coreutils (release.yml).
#
# Why not `timeout` and a process-group kill: `pnpm exec` starts its child in a
# new process group, so a kill of the group `timeout` leads reaches only
# `timeout` and pnpm. In one CI run the e2e install's apt-get (below node, sudo
# and sh) survived that kill, kept the dpkg lock, and every retry then died on
# it. So this script tracks descendants by parent links, not by group:
#
# - The attempt runs in the background, under a small perl wrapper, with its
#   output in a log file. The wrapper makes itself a child subreaper
#   (prctl PR_SET_CHILD_SUBREAPER), so a process whose parent exits is adopted
#   by the wrapper and never reparented to PID 1; it execs the command, and
#   when the command exits it records the exit status in a file and keeps
#   reaping. Every POLL seconds the script reads /proc and adds each descendant
#   of the wrapper to a tracked set of (pid, starttime) pairs. A process stays
#   tracked after its parent dies, and the start time makes a recycled pid a
#   different process.
# - The attempt ends when the status file appears (the command finished, in
#   success or failure), when it stalls, or at the deadline. Every end,
#   success included, runs the cleanup below, so nothing the command started
#   (a daemon, a process in another session) outlives the attempt.
# - Output is the activity signal: the new bytes of the log are copied to stdout
#   on every poll, and an attempt that prints nothing for STALL_WINDOW seconds
#   is stalled. An attempt that keeps printing may use the rest of the budget.
# - DEADLINE bounds the whole script (attempts, backoffs, lock waits, repairs
#   and cleanup). An attempt is ended when the budget falls to the cleanup
#   reserve (KILL_WAIT + CLEANUP_PAD), and no attempt starts with less than
#   MIN_ATTEMPT seconds left. `dpkg --configure -a` runs under a `timeout` that
#   leaves 5 s of the budget for its kill grace.
# - Ending an attempt freezes the tracked set (SIGSTOP, re-scanning until no new
#   descendant appears so nothing can spawn a replacement), SIGKILLs the whole
#   set in one `kill` call, then waits for every pair to be gone (a zombie
#   counts as gone); freezing, killing and waiting share KILL_WAIT seconds. A
#   process that survives fails the script. Nothing is killed by name, and
#   nothing outside the tracked set is touched.
# - Before a retry the locks in LOCK_FILES must be free. /proc/locks names each
#   holder. A holder the attempt started is a bug in the cleanup and fails the
#   script; any other holder gets a `::warning::` and a wait of up to LOCK_WAIT
#   seconds. Then `dpkg --configure -a` must succeed (it finishes an interrupted
#   unpack; apt keeps the .deb files it already downloaded, so a retry resumes).
# - A failed or stalled attempt gets a `::warning::` annotation, and an apt or
#   dpkg lock error in its output says so. After the last failed attempt, or on
#   any step above that cannot be satisfied, the script exits non-zero.
#
# Usage: [ELEVATE=<prefix>] install-with-retry.sh <command> [args...]
# Env:   ATTEMPTS      attempts before giving up (default 3)
#        STALL_WINDOW  seconds without new output that mark an attempt stalled
#                      (default 120)
#        DEADLINE      seconds from the script's start for everything (default 600)
#        MIN_ATTEMPT   least budget in seconds an attempt may start with (default 60)
#        POLL          seconds between scans, fractions allowed (default 1)
#        KILL_WAIT     seconds to wait for killed processes to be gone (default 10)
#        CLEANUP_PAD   seconds kept beyond KILL_WAIT when ending at the deadline
#                      (default 5)
#        BACKOFF       seconds to wait before a retry (default 5)
#        LOCK_WAIT     seconds to wait for a lock held by a foreign process (default 60)
#        LOCK_FILES    whitespace-separated lock files checked before a retry
#                      (default the dpkg and apt locks)
#        ELEVATE       command prefix for `kill` and `dpkg`, split on whitespace;
#                      unset means `sudo` unless running as root, set (even empty)
#                      means exactly that prefix. Root uses the bash builtin kill.
# Needs: bash 5, perl, coreutils (GNU, or the uutils that Ubuntu 26.10 ships:
#        `timeout`, `stat`, `head`, `tail`, `wc`, `mktemp`), dpkg, a Linux
#        /proc, and sudo when not root.
set -euo pipefail

if (($# == 0)); then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi

SECONDS=0
attempts=${ATTEMPTS:-3}
stall_window=${STALL_WINDOW:-120}
deadline=${DEADLINE:-600}
min_attempt=${MIN_ATTEMPT:-60}
poll=${POLL:-1}
kill_wait=${KILL_WAIT:-10}
backoff=${BACKOFF:-5}
lock_wait=${LOCK_WAIT:-60}
lock_files=${LOCK_FILES:-/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/cache/apt/archives/lock /var/lib/apt/lists/lock}
reserve=$((kill_wait + ${CLEANUP_PAD:-5}))

if [[ -v ELEVATE ]]; then
  read -ra elevate <<<"$ELEVATE"
elif ((EUID == 0)); then
  elevate=()
else
  elevate=(sudo)
fi

# The subreaper nr is prctl's syscall number: it makes the wrapper adopt every
# orphan of the attempt, so no descendant escapes the parent-link walk by being
# reparented to PID 1.
case $(uname -m) in
  x86_64) subreaper_nr=157 ;;
  aarch64) subreaper_nr=167 ;;
  *)
    echo "::error title=Install failed::no prctl syscall number for $(uname -m); refusing to run an attempt that could leave orphans behind" >&2
    exit 1
    ;;
esac

# The attempt runs under this perl wrapper (perl-base is in every Ubuntu
# image). It becomes a child subreaper (PR_SET_CHILD_SUBREAPER = 36), forks and
# execs the command, and keeps reaping after the command exits, writing the
# command's exit status to a file as soon as it is known. It exits once it has
# no children left, or when the script kills it.
read -r -d '' wrapper <<'PERL' || true
use strict;
use warnings;
use POSIX ();
my ($nr, $status_file, @cmd) = @ARGV;
syscall($nr, 36, 1, 0, 0, 0) == 0 or die "PR_SET_CHILD_SUBREAPER failed: $!\n";
my $main = fork();
die "fork failed: $!\n" unless defined $main;
if (!$main) {
  no warnings "exec";
  exec { $cmd[0] } @cmd or print STDERR "cannot run $cmd[0]: $!\n";
  POSIX::_exit(127);
}
my $written = 0;
while (1) {
  my $pid = waitpid(-1, 0);
  if ($pid == -1) {
    last if $!{ECHILD};
    next;
  }
  next if $pid != $main || $written;
  my $code = ($? & 127) ? 128 + ($? & 127) : $? >> 8;
  open(my $out, '>', "$status_file.tmp") or die "cannot write $status_file: $!\n";
  print $out "$code\n";
  close($out) or die "cannot write $status_file: $!\n";
  rename("$status_file.tmp", $status_file) or die "cannot rename $status_file: $!\n";
  $written = 1;
}
PERL

declare -A tracked=()     # pid -> starttime of every process the attempt started
declare -A cur_pp=() cur_st=() cur_state=()
holder_pids=() holder_files=()
leader=0
prev_bang=
active=0
log=$(mktemp)
status=0
status_file=$log.status
trap 'rm -f "$log" "$status_file" "$status_file.tmp"' EXIT

remaining() { echo $((deadline - SECONDS)); }

# Reads /proc into cur_pp / cur_st / cur_state (parent, starttime, state by pid).
# The stat line is "pid (comm) state ppid ... starttime ..."; comm may hold
# spaces and parentheses, so the fields count from after the last ") ".
snapshot() {
  cur_pp=() cur_st=() cur_state=()
  local f line rest pid
  local -a fld
  for f in /proc/[0-9]*/stat; do
    line=
    { read -r line <"$f"; } 2>/dev/null || continue
    [[ -n $line ]] || continue
    pid=${f#/proc/}
    pid=${pid%/stat}
    rest=${line##*) }
    read -ra fld <<<"$rest"
    cur_state[$pid]=${fld[0]}
    cur_pp[$pid]=${fld[1]}
    cur_st[$pid]=${fld[19]}
  done
}

# alive <pid>: the tracked process is still running (not gone, not a zombie).
alive() {
  [[ -n ${tracked[$1]+x} && ${cur_st[$1]-} == "${tracked[$1]}" ]] &&
    [[ ${cur_state[$1]} != Z && ${cur_state[$1]} != X ]]
}

# Adds the leader and every descendant of a live tracked process to `tracked`
# (using the last snapshot); sets $added to the number of new pids.
track() {
  added=0
  local pid changed=1
  if [[ -n ${cur_st[$leader]+x} && -z ${tracked[$leader]+x} ]]; then
    tracked[$leader]=${cur_st[$leader]}
    added=1
  fi
  while ((changed)); do
    changed=0
    for pid in "${!cur_pp[@]}"; do
      [[ ${tracked[$pid]-} == "${cur_st[$pid]}" ]] && continue
      if [[ -n ${tracked[${cur_pp[$pid]}]+x} ]] && alive "${cur_pp[$pid]}"; then
        tracked[$pid]=${cur_st[$pid]}
        added=$((added + 1))
        changed=1
      fi
    done
  done
}

live_tracked() {
  live=()
  local pid
  for pid in "${!tracked[@]}"; do
    if alive "$pid"; then live+=("$pid"); fi
  done
}

# Ends the attempt: freeze the tracked set, kill it in one call, wait for it.
end_attempt() {
  local round pid give_up=$((SECONDS + kill_wait))
  local -A stopped=()
  local -a fresh
  for ((round = 0; round < 10; round++)); do
    snapshot
    track
    live_tracked
    fresh=()
    for pid in "${live[@]}"; do
      [[ ${stopped[$pid]-} == "${tracked[$pid]}" ]] || fresh+=("$pid")
    done
    ((${#fresh[@]})) || break
    ((SECONDS < give_up - kill_wait / 2)) || break
    "${elevate[@]}" kill -STOP "${fresh[@]}" 2>/dev/null || true
    for pid in "${fresh[@]}"; do stopped[$pid]=${tracked[$pid]}; done
  done
  snapshot
  live_tracked
  if ((${#live[@]})); then
    "${elevate[@]}" kill -KILL "${live[@]}" 2>/dev/null || true
  fi
  while :; do
    snapshot
    live_tracked
    ((${#live[@]})) || break
    if ((SECONDS >= give_up)); then
      for pid in "${live[@]}"; do
        echo "::error title=Install cleanup::pid ${pid} ($(cat "/proc/${pid}/comm" 2>/dev/null || echo gone)) is still running ${kill_wait}s after SIGKILL" >&2
      done
      exit 1
    fi
    sleep 0.1
  done
}

# Copies the log bytes written since the last call to stdout; new bytes count
# as activity.
stream() {
  local size
  size=$(wc -c <"$log")
  if ((size > offset)); then
    # head bounds the read at the size just measured: the log may have grown.
    head -c "$size" "$log" | tail -c +$((offset + 1))
    offset=$size
    last=$SECONDS
  fi
}

# Runs one attempt under the subreaper wrapper; sets $status and $why (empty on
# success). The attempt ends when the wrapper reports the command's exit
# status (or dies without one), and every end, success included, kills what is
# left of the tracked set.
run_attempt() {
  tracked=()
  offset=0
  : >"$log"
  rm -f "$status_file"
  why=
  echo "::group::Attempt ${attempt} of ${attempts} (stall window ${stall_window}s, $(remaining)s left): $*"
  # The attempt is active before it is forked: a signal that lands between the
  # fork and `leader=$!` finds the new pid in $! (on_signal).
  prev_bang=${!-}
  leader=0
  active=1
  perl -e "$wrapper" -- "$subreaper_nr" "$status_file" "$@" >"$log" 2>&1 </dev/null &
  leader=$!
  last=$SECONDS
  local reason=
  while :; do
    snapshot
    track
    stream
    [[ -e $status_file ]] && break
    if [[ -z ${cur_st[$leader]+x} || ${cur_state[$leader]} == Z ]]; then
      break
    fi
    if ((SECONDS - last >= stall_window)); then
      reason="printed nothing for ${stall_window}s"
      break
    fi
    if (($(remaining) <= reserve)); then
      reason="reached the ${deadline}s deadline"
      break
    fi
    sleep "$poll"
  done
  end_attempt
  status=0
  wait "$leader" || status=$?
  active=0
  if [[ -r $status_file ]]; then status=$(<"$status_file"); fi
  stream
  echo "::endgroup::"
  if [[ -z $reason ]] && ((status == 0)); then
    return 0
  fi
  if [[ -n $reason ]]; then
    why=$reason
  elif grep -qE 'Could not get lock|Unable to acquire the dpkg frontend lock|dpkg frontend lock was locked' "$log"; then
    why="hit an apt or dpkg lock error (exit code ${status})"
  else
    why="failed with exit code ${status}"
  fi
}

# Fills holder_pids / holder_files from /proc/locks for every existing file in
# lock_files. A pid of -1 is an OFD lock, whose owner /proc/locks does not name.
find_holders() {
  holder_pids=() holder_files=()
  local -A inodes=()
  local f ino type pid dev
  for f in $lock_files; do
    [[ -e $f ]] || continue
    ino=$(stat -c %i "$f") || continue
    inodes[$ino]=$f
  done
  ((${#inodes[@]})) || return 0
  while read -r _ type _ _ pid dev _; do # the id, mode, access and byte range go unused
    [[ $type == '->' ]] && continue # a waiter, not a holder
    ino=${dev##*:}
    if [[ -n ${inodes[$ino]+x} ]]; then
      holder_pids+=("$pid")
      holder_files+=("${inodes[$ino]}")
    fi
  done </proc/locks
}

# The locks must be free before a retry: a tracked holder is a cleanup bug, a
# foreign holder is waited for up to lock_wait seconds (and the deadline).
wait_locks() {
  local limit=$((SECONDS + lock_wait)) warned=0 i pid desc
  ((limit > deadline)) && limit=$deadline
  while :; do
    find_holders
    ((${#holder_pids[@]})) || return 0
    snapshot
    for i in "${!holder_pids[@]}"; do
      pid=${holder_pids[$i]}
      if ((pid > 0)) && alive "$pid"; then
        echo "::error title=Install cleanup::pid ${pid} holds ${holder_files[$i]} although the attempt started it and it was killed" >&2
        exit 1
      fi
    done
    pid=${holder_pids[0]}
    desc="an unnamed process (OFD lock)"
    if ((pid > 0)); then
      if [[ -r /proc/${pid}/comm ]]; then
        desc="pid ${pid} ($(cat "/proc/${pid}/comm" 2>/dev/null || echo gone))"
      else
        desc="a process that inherited the descriptor of exited pid ${pid}"
      fi
    fi
    if ((SECONDS >= limit)); then
      echo "::error title=Install lock::${holder_files[0]} is still held by ${desc} after waiting; giving up" >&2
      exit 1
    fi
    if ((!warned)); then
      echo "::warning title=Install lock::${desc} holds ${holder_files[0]}, which this script did not start; waiting up to $((limit - SECONDS))s"
      warned=1
    fi
    sleep "$poll"
  done
}

repair_dpkg() {
  local rem
  rem=$(remaining)
  if ((rem <= 5)); then
    echo "::error title=Install repair::${rem}s left is too little to run dpkg --configure -a (it needs the 5s kill grace and more)" >&2
    exit 1
  fi
  if ! timeout --kill-after=5s "$((rem - 5))s" "${elevate[@]}" dpkg --configure -a; then
    echo "::error title=Install repair::dpkg --configure -a failed, so a retry would start on a broken package state" >&2
    exit 1
  fi
}

need_budget() {
  if (($(remaining) < min_attempt)); then
    echo "::error title=Install failed::$(remaining)s of the ${deadline}s budget left is below the ${min_attempt}s an attempt needs; not starting attempt ${attempt} of ${attempts}: ${*:1:4}" >&2
    exit 1
  fi
}

# A signal sent to this script (a terminal's Ctrl-C, a parent's kill) must not
# leave the attempt running, and a second INT or TERM must not end the script
# between the freeze and the kill, which would leave the tracked set stopped and
# alive. So the cleanup ignores both, and the exit code is the first signal's.
# A cancelled Actions job never signals this script: the runner signals only
# the step's process, which in these container jobs is the `docker exec`
# client, and it forwards no signals; removing the job container ends the
# attempt.
# shellcheck disable=SC2329 # invoked by the INT and TERM traps below
on_signal() { # on_signal <exit code>: 130 after SIGINT, 143 after SIGTERM
  trap '' INT TERM
  # Signalled after the fork but before `leader=$!`: $! already holds the
  # attempt's pid. Comparing it with the $! saved before the fork keeps the
  # previous attempt's reaped, possibly recycled, pid out.
  if ((active && leader == 0)) && [[ ${!-} != "$prev_bang" ]]; then leader=$!; fi
  if ((active)); then end_attempt; fi
  exit "$1"
}
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

for ((attempt = 1; attempt <= attempts; attempt++)); do
  if ((attempt > 1)); then
    need_budget "$@"
    rem=$(remaining)
    sleep "$((backoff < rem ? backoff : rem))"
    wait_locks
    repair_dpkg
  fi
  need_budget "$@"
  run_attempt "$@"
  if ((status == 0)); then
    exit 0
  fi
  echo "::warning title=Install attempt ${attempt} of ${attempts}::${*:1:4} ${why}"
done

echo "::error title=Install failed::${*:1:4} failed ${attempts} attempts" >&2
exit 1
