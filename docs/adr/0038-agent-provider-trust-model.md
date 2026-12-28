# ADR-0038: Agent sessions trust no repo configuration; the provider CLI is found only on absolute PATH entries

- **Status:** Accepted (supersedes the `--setting-sources project` part of [0015](0015-trust-tiers-closed-vocabulary.md) and [0016](0016-claude-code-control-protocol.md))
- **Date:** 2026-10-13

## Context

A worker's session runs the provider CLI inside a repo Swarm did not write, often one it has never
seen. Claude Code with `--setting-sources project` (ADR-0015, ADR-0016) loaded that repo's
`.claude/settings.json`. A review of the adapters measured what that costs on `claude` 2.1.296, using
only the free control requests (`initialize`, `get_settings`) so no model turn ran; on 2.1.318
(2026-11-04) the `apiKeyHelper`, `env`, agent, skill and `permissions.allow` results held with the same
requests plus `get_binary_version`:

- A repo `apiKeyHelper` **ran** during the `initialize` handshake, before any approval, and a repo
  `env` block was applied (`ANTHROPIC_BASE_URL` redirects the CLI and the user's credentials with it;
  `CLAUDE_CODE_USE_BEDROCK` switched the reported provider). `disableAllHooks` stops neither.
- Repo `.claude/agents/*.md` and `.claude/skills` loaded in Standard. That agents did not load under
  `--restricted` was measured on 2.1.296 alone.
- Repo `permissions.allow` was ignored in an untrusted folder. On 2.1.296 alone, `additionalDirectories`
  was ignored too and `defaultMode` was honored.
- `--setting-sources ""` loads none of this, while inline `--settings` still applies.

The probe had the same hole: it ran in `std::env::temp_dir()`, which is the shared `/tmp` on Linux,
so another local user's `/tmp/.claude/settings.json` ran its `apiKeyHelper` as the Swarm user whenever
the spawn dialog asked about a provider. The Restricted tier also left `EnterWorktree` reachable: the
CLI allows it without a `path` unasked in every mode (`dontAsk` only turns an "ask" into a denial),
and it creates a branch and a checkout under `<cwd>/.claude/worktrees/`. An empty `cwd` made the child
inherit Swarm's own directory (`/` for a macOS app opened from the Finder), which widened every
"working directory" limit to the whole disk. On Unix the spawn changes into the worktree before the
`execvp` search of `PATH`, so a relative or empty `PATH` entry resolved a binary the repo had
committed.

## Decision

**No repo settings load.** The probe and every Claude Code tier pass `--setting-sources ""`; the
inline `--settings` JSON is the session's only settings. Swarm itself reads
`<cwd>/.claude/settings.json` and takes only the `permissions.deny` string entries from it, appended
after the tier's deny list: a repo can narrow a session and nothing else. The appended entries are kept
in file order up to 8 KiB of JSON in total and the rest are dropped with a warning, because the
settings travel on the command line and Windows caps the whole command line at 32,767 characters; 8 KiB
still fits (the settings argument reaches about 16.4 KiB in the worst case, an entry made of quotes or
backslashes, which Windows argument quoting doubles). Swarm uses at most 1 MiB of the file: the read
stops one byte past the cap to tell a file of exactly 1 MiB from a longer one, because the reported length cannot be trusted (a symlink to `/proc/self/pagemap` reports a
regular file of length 0 and then yields zeros without end). A longer, unreadable, non-UTF-8 or
non-object file contributes no entries and is logged. A leading BOM is dropped.

**Deny lists.** Every tier denies `EnterWorktree`, `ExitWorktree` and `Agent(isolation:*)` (the Agent
tool's `isolation` parameter gives a subagent its own branch and checkout, or with `remote` a cloud
sandbox). Every tier also denies `SendMessage` and `ListAgents`, which reach the operator's other Claude
Code sessions (`SendMessage` can also resume a finished subagent in the background, so a worker starts a new Agent
instead), and `ScheduleWakeup`; Standard and WriteEnabled deny `Monitor`, which Restricted never has.
`ScheduleWakeup` and `Monitor` start turns Swarm did not send, as do the background tasks and scheduled
prompts that `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` and `CLAUDE_CODE_DISABLE_CRON=1` turn off in every
child. Restricted also denies `PowerShell` (the flag removes it; the entry is a second fence, like `Bash`), `DesignSync` (writes to
claude.ai design projects), `WebSearch` and `PushNotification` (send data out), so "Restricted" means
no writes and no outbound side effects. The inline settings also set `disableBypassPermissionsMode`
and `disableAutoMode` to `"disable"` (with them `--permission-mode auto` came back as `default`),
`crossSessionInbound` to `"refuse"` (no other session on the machine can message a worker;
`--restricted` opens no inbox since 2.1.290), `disableWorkflows` to `true` (a workflow's result arrives
in a later turn) and `enableArtifact` to `false` (the CLI's built-in artifacts server stays off, which
`--strict-mcp-config` alone does not promise).

**The Bash patterns are a convenience fence.** Standard and WriteEnabled still deny `Bash(rm -rf*)`,
`Bash(git push --force*)`, `Bash(git push -f*)`, `Bash(git reset --hard*)` and `Bash(sudo*)`, but shell
spellings are unbounded (`rm -r -f`, `git push origin +main`) and PowerShell is not covered. The gate is
the permission mode plus the human: in `manual` every call the CLI does not auto-approve becomes a
`can_use_tool` ask, and `acceptEdits` additionally auto-approves file edits and
`mkdir`/`touch`/`rm`/`rmdir`/`cp`/`sed` in the working directories (2.1.296 source). `mv` is asked from
Claude Code 2.1.340 on (its CHANGELOG); an older accepted CLI (2.1.318 to 2.1.339) can still run it
unasked. Where the CLI's PowerShell tool is on, `Set-Content`, `Add-Content`, `Clear-Content` and
`Remove-Item` on in-scope paths run unasked too (permission-modes docs, read 2026-12-25). No more
patterns are added.

**A private probe directory.** Each probe runs in a fresh `swarm-claude-probe-<uuid>` directory under
the temp root, created non-recursively (it fails rather than reuse an existing path) with mode `0700`
on Unix, and removed when the probe returns.

**Absolute working directory.** Both adapters refuse a spawn whose `cwd` is empty, relative, missing or
not a directory ("Agent Session Needs An Absolute, Existing Working Directory") before building any
argv.

**Absolute PATH only.** Both adapters resolve the CLI over the absolute entries of `PATH` and nowhere
else: relative and empty entries are skipped, the current directory is never searched, and nothing
found is "Not Found On PATH" at probe and a spawn error, never a bare name for the OS to search. Claude
looks for an executable `claude` (Unix) or `claude.exe` (Windows); an npm `claude.cmd` shim maps to the
`node_modules/@anthropic-ai/claude-code/bin/claude.exe` beside it, since the shim itself is never run.
Codex uses the same rule (an executable `codex` on Unix; on Windows the `PATHEXT` lookup, which finds
the npm `codex.cmd` shim) and no longer falls back to the bare name. The Claude adapter caches the
resolution: a probe resolves afresh, a spawn reuses it.

## Consequences

- **A Standard or WriteEnabled worker no longer receives the repo's `CLAUDE.md`, `.claude/rules` or
  `.claude/skills`.** The 2.1.296 CLI gates them on the `projectSettings` source: verified at runtime on
  Claude Code 2.1.296 (2026-10-13), where the exact Standard argv loaded none of them, planted agents or
  an `apiKeyHelper`, while `--setting-sources project` loaded all of them. `AGENTS.md` did not load under
  either setting, and its gating remains source-only. Swarm feeds `AGENTS.md` and `CLAUDE.md` back as a
  counted system-prompt append (see the amendment of 2026-12-01). Repo `.claude/agents` and the repo's
  `permissions.ask` no longer load either.
- The Agent tool's `isolation: "worktree"` creates a worktree too. Every tier denies
  `Agent(isolation:*)`, the CLI's `Tool(param:value)` rule form (added in Claude Code 2.1.178, per the 2.1.178 entry of
  Claude Code's CHANGELOG; the probe's 2.1.318 floor includes it), which matches an Agent call that sets any `isolation` value and leaves other
  Agent calls alone. The CLI refuses such a call itself, with no `can_use_tool` ask, and it appears in
  `result.permission_denials`. The fixtures prove the argv and that report path; the real CLI's refusal is
  not measured, because it needs a model turn.
- The probe refuses any CLI older than 2.1.318, and one whose version is missing or unreadable ("Claude
  Code 2.1.318 Or Newer Required"); 2.1.318 is the newest release this boundary was measured on. Claude
  Code's `stable` channel (2.1.330 on 2026-12-01, npm dist-tags) meets it. Measured 2026-11-04 on `claude` 2.1.318 with
  Swarm's exact probe, Standard, WriteEnabled and Restricted argv, in a directory with a planted
  `.claude/settings.json` (one run: an `apiKeyHelper` that writes a marker; one run: `env`
  `CLAUDE_CODE_USE_BEDROCK=1`), a planted agent, skill, rule and `CLAUDE.md`. In all eight runs no
  marker was written, `apiProvider` stayed `firstParty`, `initialize` listed neither the planted agent
  nor the planted skill, and `get_settings` listed only `flagSettings`. The same argv with
  `--setting-sources project` ran the helper (`apiKeySource: "apiKeyHelper"`), switched the provider
  to `bedrock`, and listed the agent, the skill and `projectSettings`. `CLAUDE.md` and `.claude/rules`
  gating needs a model turn and is verified only on 2.1.296.
- A repo agent's `permissionMode` could raise a subagent's mode (read in the CLI source, not verified
  at runtime); with no repo agents loaded this cannot arise from the repo.
- The probe directory is removed before `probe()` returns. If the probe future is dropped first, a drop
  guard removes it on the blocking pool, concurrently with the kill and reap of the probe's `claude`
  child, retrying for about 5 s while that child still holds it as its working directory.
- A same-user process could swap `.claude/settings.json` for a FIFO between the metadata check and the
  open, and the read would then block on that spawned task; this is accepted because it needs same-user
  write access to the worktree.
- Codex repo-config trust, measured on codex-cli 0.163.0-alpha.5 via `config/read`: with a fresh
  `CODEX_HOME` and no trust entry, the project layer (`.codex/config.toml`) is listed but disabled
  ("To load project-local config, hooks, and exec policies, add <dir> as a trusted project in
  <CODEX_HOME>/config.toml"), and its model and `approval_policy` were not applied. Codex workers run
  with a private `CODEX_HOME` with no `[projects]` trust entries (amendment of 2026-11-04). Codex adds one
  by itself for a `thread/start` that names a `cwd` its sandbox can write to
  (`app-server/src/request_processors/thread_processor.rs`, 0.154.0 to 0.181.0-alpha.18, read
  2026-12-27), so Swarm names none (amendment of 2026-12-27), and a repo's `.codex/` stays disabled for
  every worker whatever the operator trusts.
- Probe and spawn can still resolve different binaries if a `PATH` directory changes between them; the
  cache narrows that for Claude, and changing a `PATH` directory already needs the user's own write
  access.

## Amended 2026-10-14

The Claude adapter's `spawn` and `probe` futures are drop-safe. A `Process` holds its child in a drop
guard that kills and reaps it on the blocking pool, and `spawn` dismisses the guard only when the child
moves into the session's state, so a spawn future dropped mid-handshake leaves no running `claude`, no
registered session and no `agent_session_started` event. The probe directory has its own drop guard that
removes it on the blocking pool, retrying while the dying child may still hold it as its working
directory (Windows refuses to remove a directory that is a live process's cwd). This removes the leak the
bullet above used to accept. A caller dropped at any point after the process is created is covered too:
the child is guarded before it leaves the blocking task.

One gap remains and is accepted: a probe dropped during `private_probe_dir().await` can still leave an
empty directory, created after the drop and before any guard exists.

## Amended 2026-11-04: a private `CODEX_HOME` per Codex worker

A Codex worker inherited the operator's Codex home (`~/.codex`) and with it every MCP server that home
exposes: 12 on the measuring host by `mcpServerStatus/list` (2026-11-04), of which 3 are keys of
`mcp_servers`, four come from Codex plugins (cloudflare, context7, gitlab, vercel) and `codex_apps` is
built into the CLI, so no `mcp_servers` edit reaches them. A `-c 'mcp_servers={}'` override merges an
empty table into the loaded one: with it, `config/read` returned the same three keys.

Every Codex child runs with `CODEX_HOME` at `<data dir>/codex-home/<worker id>`
(`crates/swarm-core/src/agent/codex/home.rs`). The home holds a Swarm-written `config.toml`, rewritten
at every spawn, with no `[mcp_servers]` table, no plugins and no `[projects]` trust entries, and a
`[features]` table that turns off eight features: `apps` (the built-in `codex_apps` connectors),
`remote_plugin`, `computer_use`, `browser_use`, `browser_use_external`, `browser_use_full_cdp_access`,
`in_app_browser` and `skill_mcp_dependency_install`. It turns `write_stdin_approval` on, and under the approval
policy `untrusted` `unified_exec_tty` off (amendment of 2026-12-27). codex-cli 0.168.0-alpha.1, 0.172.0,
0.174.0-alpha.15, 0.180.0 and 0.181.0-alpha.18 list the eight as `stable`, enabled by default. When the operator is signed in
through a file, the home also holds a copy of the operator's `auth.json` (copied when missing or
older than the source, kept when newer). Codex keeps its own state
there, so `thread/resume` finds a worker's threads; `kill_worker` deletes the home once the worker is
gone (`CodexAdapter::remove_worker_home`), the `auth.json` copy included. In its first ten seconds or so
Codex clones its plugin catalog into the home with `git`, and exits at stdin EOF without ending that
(0.181.0-alpha.18, 2026-12-26), so a kill ends every process Codex leaves running; a removal that something
still blocks is tried for 5 s more. A stop of the daemon leaves such processes running and tries for 200 ms
only. Either deletes `auth.json` and `config.toml` before the rest, so a home that something holds keeps no
login. What is left after that, and the homes of workers that ended with Swarm itself, the next start
deletes: no worker outlives its run, so every home it finds has no owner.
An adapter built without a data directory refuses to spawn rather than fall back to the operator's
home. The fs commands deny every path under `<data dir>/codex-home/`
([ADR-0035](0035-ai-tool-approval-and-fs-scope.md)).

Evidence, codex-cli 0.168.0-alpha.1, 2026-11-04: with `CODEX_HOME` at an empty directory, `config/read`
returned no `mcp_servers` keys and `mcpServerStatus/list` returned an empty list; the operator's home
returned 3 keys and 12 servers. Limits of that evidence:

- The 0 servers were measured only without a login (no `auth.json` in the private home). In an empty
  home `codex features list` reads all eight features `true` on all five builds (0.180.0 and
  0.181.0-alpha.18 on 2026-12-25, the others on 2026-12-01); in a home holding only Swarm's
  `config.toml` all eight read `false` on 0.172.0 and 0.174.0-alpha.15 (2026-12-01) and on 0.180.0 and
  0.181.0-alpha.18 (2026-12-25). On 0.168.0-alpha.1 the home was measured with only the first five keys, and the
  three browser keys (`browser_use_external`, `browser_use_full_cdp_access`, `in_app_browser`) read
  `true`; they read `true` on 0.172.0 and 0.174.0-alpha.15 as well while `browser_use` was the only
  browser key off. Those are `codex features list` readings; which tools each of the eight grants a
  worker is not measured. Whether a signed-in worker still gets a server the CLI builds in is not
  measured; a signed-in rerun needs the owner's go-ahead.
- Features left at Codex's default in a private home on purpose, each read `true` in a home holding
  only Swarm's `config.toml` (0.168.0-alpha.1, 0.172.0, 0.174.0-alpha.15, 2026-12-01; 0.180.0, 0.181.0-alpha.18,
  2026-12-25): `plugins` (the
  private home has no plugins installed), `hooks` (the home has no hooks, and project-local hooks
  need a trusted project, which no session of Swarm grants) and `image_generation` (a model tool that
  spends the operator's account; it is not a sandbox escape). Whether a tool reaches a worker through
  any of them is not measured.
- User skills under `~/.agents/skills` are outside `CODEX_HOME` and still load in every worker at any
  tier (`skills/list` returned 63 user-scope skills). Skill isolation is an owner question.
- Not run: a token refresh inside a private copy; the installed CLI reports "refresh token was already
  used", so one refresh may invalidate the operator's and the other homes' copies.

## Amended 2026-12-01: repository instructions reach Claude workers as a size-counted append

Standard and WriteEnabled Claude workers keep `--setting-sources ""` and receive the repository's own
instructions as a system-prompt append whose bytes are counted against a committed budget.
`.claude/rules` and `.claude/skills` stay unloaded.

- **Channel.** Swarm reads `<cwd>/AGENTS.md` and `<cwd>/CLAUDE.md` (the worktree root for an isolated
  worker) and sends them as the `initialize` request's `appendSystemPrompt`, a field both 2.1.318 (the
  probe's floor) and 2.1.333 declare on that request. It is not a flag, which would put up to about 66 KiB
  on a command line Windows caps at 32,767 characters beside the inline `--settings`, and not a file, which
  a dropped spawn would leave behind. Restricted workers and the probe receive neither file and open none.
- **Read rules.** No walk up the tree, and `@` imports pass through as text, so nothing else is opened. A
  symlink counts only when it resolves to a regular file inside the canonical working directory; an outside
  target, a directory, a FIFO, a dangling link, an unreadable file and a file that is not UTF-8 contribute
  nothing and are logged. A leading BOM is dropped and CRLF and lone CR become LF. Each file is cut at
  32,768 bytes (Codex's default `project_doc_max_bytes`) on a character boundary and its section ends with a
  visible marker naming the kept and original bytes. A read stops one byte past 1 MiB and times out after 5 s.
- **Budget.** `crates/swarm-core/src/agent/instruction-budget.json` records the appended system bytes per
  provider CLI: `claude-code` 16,986 for this repository (file bytes plus 344 bytes of framing), `codex` 0
  (Swarm appends nothing; the entry records what Codex loads itself). A test measures this repository's
  files and fails when a count differs from the file, so a change to a count changes the file in the same
  diff.
- **Record.** The event log gains nothing: no event carries the text. The spawn's tracing info line logs
  per-file bytes, the total and the SHA-256 of the append (`sha2` `0.11.3`), never the text.
- **Open.** The CLI's `appendSubagentSystemPrompt` is not used, so Task-tool subagents of a Claude worker
  do not receive the append.
- **Accepted limits.** A hard link, or a path component swapped between the canonical check and the open,
  can bring in a file from outside the working directory. That needs same-user write access to the
  worktree and is accepted like the `settings.json` FIFO case. On case-insensitive file systems (Windows,
  macOS by default) a file named `agents.md` is read as `AGENTS.md`.

## Amended 2026-12-27: nothing reaches an allowed Codex command unasked

Under `untrusted` (Restricted and Standard) Codex asks about every command that no exec-policy rule allows. Two
ways led past that question, read in the sources of 0.180.0 and 0.181.0-alpha.18:

- **A terminal.** What the model types into a running command is not asked about, and on Windows, where Codex has
  no sandbox under Swarm's configuration, one Allow for a shell covered everything typed into it. The private
  `config.toml` turns `unified_exec_tty` off wherever `untrusted` is sent, in every folder and on every platform. A
  program that needs a terminal cannot be used there. The model is not offered one, is told so if it asks, and
  a long-running command goes on without. Under `on-request` (WriteEnabled) commands keep their terminals.
  Codex asks there about text for a command that was let out of the sandbox, but has that question
  (`write_stdin_approval`) off by default before 0.158.0, so the private `config.toml` turns it on in every tier.
- **The repository.** `thread/start` with a `cwd` trusted the project as soon as its sandbox could write there, and
  loaded its `.codex/`: `rules/` that let commands run unasked and outside the sandbox, hooks, MCP servers, and settings
  that outrank the private ones. Swarm leaves `cwd` out in every tier, starts the server in the folder, and refuses a
  session whose thread reports another one. Marking the project `untrusted` was rejected: Codex then does not read its
  `AGENTS.md` either.

A Codex that does not know `unified_exec_tty` ignores it in silence. The key came with 0.154.0-alpha.4, so Swarm
drives Codex 0.154.0 and newer: the first stable release whose sources refuse a terminal and close every other
input. Every stable release from there to 0.180.0 knows each key that the private `config.toml` names, and a
setting that Swarm relies on is written there and not left to the default of the release that runs. The version
is the one that the running server states in its answer to `initialize`, because `codex --version` can find
another program. An older server, and one whose version cannot be read, gets no session, before it hears of a
thread. The probe starts a server of its own for this (in a private home with no login, with Codex's plugins off
so that it downloads nothing), so the page that starts a thread says so before Start.

Codex's Windows sandbox that needs no administrator (`[windows] sandbox = "unelevated"`) stays off until it is
proven on real machines. What that takes, and what stays open, is in `crates/swarm-core/src/agent/codex/tier.rs`.
