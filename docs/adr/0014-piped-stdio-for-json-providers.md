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
program it starts, and a walk stops where a parent has gone. The `process-wrap` crate makes the job, for
Windows only and without `unsafe` here: the child starts suspended and runs once it is in the job, so
nothing that it starts is outside. The job has no limit that kills when its last handle closes, so only a
forced end reaches the tree.

## Consequences

- Provider stderr is captured, not shown in a terminal.
- A forced end of a provider ends its process tree. On Unix a descendant that moved to another process
  group or session (a program that a command detached) gets away; on Windows none does.
- A Claude Code that exits on its own within its grace leaves what it started running, on every platform.
  What a Codex leaves is ended with it (`stop_tree_and_leftovers`), because it can hold the worker's
  private home: on Windows that takes along an editor or a server which a command detached.
- The old Rust Anthropic client, SSE parser and queue (the `ai/` module) were deleted in the same
  change that introduced this ([ADR-0019](0019-webview-chat-beside-adapters.md)); the framer is the
  descendant of the SSE loop's line splitter.
