# ADR-0014: Piped stdio, not a PTY, for JSON-protocol provider CLIs

- **Status:** Accepted
- **Date:** 2026-08-14

## Context

Workers' shells run on a pseudo-terminal (`portable-pty`, ConPTY on Windows). The provider CLIs speak
newline-delimited JSON on stdin and stdout. A PTY's line discipline echoes input, injects `\r` and can
inject ANSI escapes, any of which corrupts NDJSON framing.

## Decision

`worker/proc.rs::spawn_piped` runs a provider CLI over `Stdio::piped()`. A named `piped-out-<pid>`
thread reads stdout and frames it with `NdjsonFramer`, sending each line with a blocking send into a
bounded `mpsc(4096)` (a slow consumer blocks the thread and fills the child's stdout pipe; nothing is
dropped, and no Tokio runtime is needed), and a `piped-err-<pid>` thread drains stderr.
On Windows the child is created with `CREATE_NO_WINDOW`. `spawn_pty` stays the substrate for
interactive shells; `spawn_piped` is the only one a JSON provider may use.

The framer scans linearly (its `\n` search resumes from a cursor, so each byte is examined once) and
caps a line at `MAX_LINE_BYTES` (10 MiB): an unterminated line past the cap returns
`AppError::LineTooLong`, discards the rest of that line, and keeps parsing. The caller still treats it
as a session-level failure. A provider is stopped with its process tree (`PipedHandle::stop` /
`proc::stop_tree`: the provider's exit sequence, its grace, then `SIGKILL` to its process group on Unix
or the end of its job object on Windows, one of which `spawn_piped` gives each child); `stderr_tail`
keeps the last 4 KiB of stderr so a provider's fatal startup message is recoverable.

A job, and not `taskkill /T`, because the numbers of parents do not hold a tree together on Windows: Git
Bash, in which both providers run their commands, puts a short-lived process between a shell and each
program it starts, and a walk stops where a parent has gone. Windows makes
the child in its job: the job stands in the attributes of the start (`PROC_THREAD_ATTRIBUTE_JOB_LIST`), so
nothing that the child starts is outside. No child is started suspended, put in the job and then resumed,
because a daemon that is killed between those steps would leave it suspended for ever, with the pipes and the
folder that it holds. The job has no limit that kills when its last handle closes, so the tree ends only when
Swarm ends it.

std passes such attributes on in `CommandExt::spawn_with_attributes` alone, behind the unstable feature
`windows_process_extensions_raw_attribute` (rust-lang/rust#114854). `swarm-core` enables it for Windows
only, because the alternative is a `CreateProcessW` of our own: std's search for the program, its quoting for
batch files, its environment block and its pipes, all in `unsafe`. The toolchain is a dated nightly, so the
feature can change its form only in a commit that moves the pin, where the build for Windows fails: adapt
`Job::spawn` in `worker/tree_kill/windows/job.rs`, its one use, or keep the older nightly until that is
possible. The two calls that make and end a job, for which std has nothing, are in the same file and hold the
only `unsafe` outside tests.

## Consequences

- Provider stderr is captured, not shown in a terminal.
- A forced end of a provider ends its process tree. On Unix a descendant that moved to another process
  group or session (a program that a command detached) gets away. On Windows nothing that is started in the
  job leaves it, and a program that asks to (`CREATE_BREAKAWAY_FROM_JOB`) is refused, so it may not start. What
  another service starts on request, as WMI does, is outside the job and runs on.
- An idle provider exits by itself when its stdin closes. What it leaves running ends with a kill of the
  worker (`stop_tree_and_leftovers`), because it can write on in the worktree and the private Codex home that
  the kill removes. A session that is only shut down (`agent_shutdown`, the end of the app or of the daemon)
  leaves it, so that an editor or a server which a command detached is not lost. Codex on Unix is the
  exception: there its process group is ended in both cases, since a detached program is not in it.
- On Windows a shutdown therefore also leaves the `git clone` of Codex's plugin catalog, which ends by itself.
  Nothing tells it from an editor: both can hold Codex's stdout, because what a CLI written in Rust starts
  through Git Bash inherits that handle. The clone writes in the private Codex home, which can then not be
  deleted. A stop of the daemon therefore tries that for 200 ms and not for the 5 s of a kill, because Windows
  ends a process about 5 s after its console closes. It deletes the home's `auth.json` and `config.toml` first,
  so what stays holds no login, and the next start deletes the rest.
- The old Rust Anthropic client, SSE parser and queue (the `ai/` module) were deleted in the same
  change that introduced this ([ADR-0019](0019-webview-chat-beside-adapters.md)); the framer is the
  descendant of the SSE loop's line splitter.
