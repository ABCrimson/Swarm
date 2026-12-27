# ADR-0035: Webview AI tools need per-call approval; the file commands canonicalize and deny secrets

- **Status:** Accepted
- **Date:** 2026-10-10 (one call at a time, the arming delay and the scroll hold 2026-12-02)

## Context

The webview chat's built-in tools ran the moment the model requested them: a command typed into a
worker's terminal, a worker killed, a file read or written. Tool input is untrusted model output, and
anything the model reads (a file, a terminal) can steer it. Behind the tools, `read_file` and
`write_file` normalized paths lexically only, with no deny list, so a local caller could read
`swarm-config.json` (the Anthropic API key) or `daemon-token`. Three weaknesses surfaced in review of
the first approval gate: it sat in the tool runner, not the tool; a "session" grant meant any input
forever; and the prompt was a sentence interpolating model text, which a crafted value could spoof.

## Decision

**Approval, in `src/lib/tools.ts`.** `spawn_worker`, `kill_worker`, `run_command`, `read_file` and
`write_file` wait for the user inside their own `execute`, after the input validates, so
`toolRegistry.get(name).execute()` cannot act unapproved. `get_metrics` and the sandboxed custom tools
have no backend side effect and are not gated. Answers are Allow Once, Allow For Session and Deny.

- A session grant is keyed by tool, worker and the exact arguments (the command string, the path as
  given and `read_file`'s line limit, the worker id, the spawn name). It never releases another
  pending call, and `write_file` is never offered one.
- `ToolApprovalPrompt` shows one waiting call at a time, the oldest, with the count of the others
  beside its tool name. It shows the tool and every field of the validated input as escaped data:
  backslashes doubled, newline/CR/tab spelled out, every other control, bidi and zero-width
  character as `\uXXXX` (`\u{XXXXX}` above U+FFFF; only a joiner, variation selector or tag
  character inside an RGI emoji, or a ZWNJ or ZWJ inside an Arabic, Syriac or Indic word, stays raw,
  and a bidi control never does), non-string values as canonical JSON, `write_file` also the byte
  size. A value over 500 characters is cut on the raw value with a hidden-count; commands and paths
  are never cut.
- A shown call answers nothing for its first 500 ms on screen (`ARMING_DELAY_MS`): all three buttons
  are disabled. Answering one call puts the next call's buttons where the pointer and the keyboard
  already are, so without the delay a double click or a key repeat would answer a call nobody has
  read. The delay counts from the frame after the one that first paints the call, starts again each
  time the call's page is shown after being hidden, the window regains focus or the document becomes
  visible (the click that brings a window forward lands on whatever is under the pointer, so browser
  permission prompts restart their delay on focus too), or any `<dialog>` fires `cancel` or `close`,
  or the command palette (a Radix dialog, which fires neither) closes (a call that arrives under a
  modal dialog or the palette arms behind it, and the press that dismisses it, or a palette item
  chosen over the button, would otherwise reach a button nobody could read; a press between a
  `close()` call (a dialog's own button, or the backdrop fallback where `closedby` is missing) and
  its queued `close`, up to a frame later, is not covered), and fails closed (a frame or timer that
  never comes arms nothing); a pointer press that began before the call armed answers nothing when
  it is released after. The agent permission row (Allow and Deny on a Claude Code or Codex request, in
  `AgentChat`) arms the same way through the same hook (`src/hooks/useArmed.ts`): its transcript is
  pinned to the newest row, so a new request's buttons land where the last one's were, and another
  row's where the one before it stood: both buttons arm again whenever the row moves. Its Allow also
  stays off until the row's head, with the tool's whole name, and the whole last line of its arguments,
  with no value cut, have each been on screen for 500 ms, and whenever that last line is not on screen
  (`src/hooks/useShownToEnd.ts`), because the pane can be lower than the row and a later request pushes
  this one up. Lines the user scrolled past do not hold it: the row says how many there were
  (`src/hooks/useShownRows.ts`). It stays off while the request is not all there
  (`src/hooks/useWholeRequest.ts`: no seq yet, an input the session list cut), because the provider runs the
  whole input, not what the page shows. It stays off for good where a Codex command request names neither a
  command nor a host, or a Codex file change does not hold its patch (the adapter adds it, see
  [ADR-0017](0017-codex-app-server-protocol.md)). It arms again whenever the arguments on screen change,
  the last part's arrival included; Deny waits for none of it.
- Once the call is armed, Deny is live, and Allow Once and Allow For Session stay off until each cut
  value has been expanded with Show All and the end of the arguments, with no value cut, has been on
  screen. The arguments scroll in a box above the buttons that shrinks with the pane, so without
  this hold Allow could be given with part of the arguments never shown. An `IntersectionObserver` with no root watches
  1 px sentinels at both ends of the arguments' last pixel row, so the end counts only while both are
  visible at once through every clip (the argument scroller, the prompt band, the chat pane and the window),
  whether scrolled to or fitting without scrolling; each Show All expansion holds Allow again until
  the new end has been on screen. An engine without `IntersectionObserver` keeps Allow off.
- Stopping a turn or killing its worker denies the turn's pending tool calls: `runTurn` denies them
  when its abort signal fires, and `worker_killed` cancels the worker's turn.

**File commands, in `crates/swarm-core/src/commands/fs.rs`.** The path is canonicalized (for a write:
the parent and, when it exists, the target) and the scope and deny checks run on the real path. The
deny list is `swarm-config.json`, `swarm-secrets.json` and `daemon-token` (and names prefixed with them,
such as `.daemon-token.<rand>` and `.corrupt-<ms>` backups) in the data directory, compared
case-insensitively, every path under the data directory's `codex-home/` (the Codex workers' private
homes; canonical prefix match), and the home credential stores in `DENIED_HOME_ENTRIES`
([File System Commands](../api.md#file-system-commands) lists them). A write to the app's own state
files (`DENIED_WRITE_DATA_FILE_PREFIXES`) is refused too. On Windows a write is also refused for a
file name with `:` (alternate data streams), a trailing `.` or space, or a reserved device name.
Canonicalizing opens the path, which for a Windows UNC path contacts the server it names,
so a path on a share that holds no scope root, or in a device namespace, is refused before that.
Otherwise the lexical form only chooses the error once canonicalization fails.

## Consequences

- Every machine-acting tool call interrupts the user once, unless an identical call was granted for
  the session. That is the price of an agent that can type into a shell.
- Approval is not a sandbox: an approved `run_command` runs with the user's rights, and a grant keyed
  by the path as given does not follow later changes to what that path resolves to.
- The Rust commands and the webview `fs` plugin's static deny scope
  ([ADR-0030](0030-tauri-3-alpha-capability-scoped-fs.md)) deny the same 18 home stores. In the data
  directory the plugin denies everything, the Rust commands only the credential files and `codex-home/`
  (and writes to the app's own state files); the plugin only reaches dialog-picked paths.
- A hard link to a secret is not detected. The Windows 8.3 and stream cases have `#[cfg(windows)]`
  tests that run only on the Windows CI runner.
- `read_file` and `write_file` stay `Denied` over `swarmd`
  ([ADR-0021](0021-command-registry-remote-policy.md)).

See [Who Can Call What](../api.md#who-can-call-what) and [File System Commands](../api.md#file-system-commands).
