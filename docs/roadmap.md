# Roadmap

> The next ten major releases of Swarm and the minor releases between them, as planned on 2026-10-13 and amended by the owner's decisions since.

---

## Table of Contents

- [How To Read This](#how-to-read-this)
- [The Ten Majors At A Glance](#the-ten-majors-at-a-glance)
- [Minor Releases Before 0.15.0](#minor-releases-before-0150)
- [0.15.0 Thread Shell And Durable Spine](#0150-thread-shell-and-durable-spine)
- [Minor Releases Before 0.16.0](#minor-releases-before-0160)
- [0.16.0 Recoverable Jobs](#0160-recoverable-jobs)
- [Minor Releases Before 0.17.0](#minor-releases-before-0170)
- [0.17.0 Governed Organization](#0170-governed-organization)
- [Minor Releases Before 0.18.0](#minor-releases-before-0180)
- [0.18.0 Review And Ship](#0180-review-and-ship)
- [Minor Releases Before 0.19.0](#minor-releases-before-0190)
- [0.19.0 Accountable Operations](#0190-accountable-operations)
- [Minor Releases Before 1.0.0](#minor-releases-before-100)
- [1.0.0 Release Evidence](#100-release-evidence)
- [Minor Releases Before 1.1.0](#minor-releases-before-110)
- [1.1.0 Measured Value](#110-measured-value)
- [Minor Releases Before 1.2.0](#minor-releases-before-120)
- [1.2.0 The Agent Surface](#120-the-agent-surface)
- [Minor Releases Before 1.3.0](#minor-releases-before-130)
- [1.3.0 Causal Record](#130-causal-record)
- [Minor Releases Before 1.4.0](#minor-releases-before-140)
- [1.4.0 Scale What Wins](#140-scale-what-wins)
- [Not Scheduled](#not-scheduled)
- [What This Roadmap Does Not Promise](#what-this-roadmap-does-not-promise)
- [Sources](#sources)

---

## How To Read This

- **Where the plan starts.** The current release is 0.14.1 (2026-12-01; `package.json` version, and the Cargo workspace version in `Cargo.toml` matches). It holds the Tauri 3 (alpha) modernization and the product fixes of Milestone 0 (M0), for example per-command RPC deadlines for ship over `swarmd` (M0.6), and since 0.14.0 a narrower trust boundary for workers and the daemon (a private Codex home, plaintext `swarmd` only to loopback unless `--allow-plaintext-lan`, the Anthropic API key in the OS keychain); its breaking changes are listed under `[0.14.1]` in `CHANGELOG.md`. It is the starting line, not one of the ten. Milestone 0's event-log durability change ([ADR-0039](adr/0039-event-log-flushes-every-commit.md), `synchronous=EXTRA`) is measured on macOS (APFS, p50 0.75 ms) and native Windows NTFS (p50 3.37 ms) on GitHub-hosted runners, under the ADR's 5 ms gate, so group commit is not required (the ADR's amendment of 2026-10-14; G3 V-A2).
- **What a major is.** A named release that delivers one outcome a user can observe. Before 1.0 a major is a `0.y.0` release (SemVer treats every 0.y bump as possibly breaking). From 1.0 on, a major that keeps every stored event log, wire frame and command contract compatible ships as the next `1.y.0`; a major that breaks any of them ships as the next `x.0.0` instead, and the table below shifts by that one number.
- **What a minor is.** The point releases between two majors (`0.y.z` / `1.y.z`): dependency refreshes, follow-ups, hardening, docs truth, and small additions built only on commands and events the previous release already has. A minor never changes a stored log, a wire frame or a command contract.
- **Where 1.0 falls, and why.** 1.0.0 is the sixth major. By then the event log is durable and replayable with upcasters (0.15.0), one job survives a crash without repeating an effect (0.16.0), acceptance is bound to an exact tree and reviewed by an identity other than the author (0.17.0), and every attempt's cost is ledgered (0.19.0). 1.0.0 itself adds release evidence: signed and notarized installers, and signed attestations over the event log that `swarm verify` checks (build-provenance attestations already ship). 1.0 is a compatibility and trust promise, not a claim that more agents produce better work. That claim is measured in 1.1.0, and 1.4.0 builds the cross-provider team lead only if the governed arm wins there.
- **Sizes.** S is at most 2 days, M at most 1 week, L at most 3 weeks, XL more than 3 weeks of one focused lane. A size is an estimate of effort, not a date.
- **How acceptance is proven.** This applies to every major; each section names its specific evidence.
  1. Each named test or command passes on the exact integrated tree, and the evidence records argv, timestamps, exit code, tree hash, runtime identities (toolchain and provider CLI versions) and fixture and output digests (the M0 evidence rule).
  2. A reviewer that did not author the change reviews it and can refute it; acceptance binds to the tree that reviewer saw.
  3. Performance claims carry measured numbers from a committed benchmark or budget run, never estimates.
  4. The frontend, Rust and end-to-end gates are green, the dependency-freshness sweep reports nothing behind except documented holds (`.peak-modern-holds.json`), and every doc the release touches states the code at its head.
- **Ids.** `W<n>.<x>` (epics), `W2-T<nn>` (Wave 2 tasks), `M<n>` / `M<n>.<m>` (milestones), and `Q<n>` and `N<n>` (owner questions; open unless the line that cites one says when it was decided) refer to the maintainer's planning record (2026-10-10 to 2026-10-13), which is not part of this repository. They are kept so each line here traces to its source. `G<n>` names a 2026-10-13 integration report in the same record.

---

## The Ten Majors At A Glance

| # | Version | Name | The Outcome You Get | Size | Depends On |
|---|---------|------|---------------------|------|------------|
| 1 | 0.15.0 | Thread Shell And Durable Spine | You work in threads: who needs you, what each agent did and why, one to four side by side, answered and shipped from one window. Under it, a command happens exactly once or visibly fails, survives a crash or restart, and reaches every client within bounded time and bytes. | XL (estimate) | 0.14.1 |
| 2 | 0.16.0 | Recoverable Jobs | A job you submit survives a crash or restart, resumes from durable state, and never repeats an external effect blindly; a thread can be reopened after its process has gone. | XL (estimate) | 1 |
| 3 | 0.17.0 | Governed Organization | Agents drive Swarm through scoped tools, managers split work into child assignments, and a reviewer other than the author accepts the exact tree. | XL (estimate) | 1, 2 |
| 4 | 0.18.0 | Review And Ship | You comment on, rewind and ship each worker's changes as a pull request, with every hunk tied to the event log, and agents from the ACP Registry run as workers. | XL (estimate) | 1, 3 |
| 5 | 0.19.0 | Accountable Operations | You see what every attempt costs, every resource is bounded, and the job, review and cost views stay usable at 30-40 workers. | XL (estimate) | 2, 3, 4 |
| 6 | 1.0.0 | Release Evidence | Signed, notarized installers with attestations you can verify, scoped remote access, and safe updates. | XL (estimate) | 1-5 |
| 7 | 1.1.0 | Measured Value | Published measurements of single-agent versus governed runs on a fixed task corpus, from a developer pilot. | L (estimate) | 2-6 |
| 8 | 1.2.0 | The Agent Surface | Full provider fidelity in the conversation: mentions, commands, plan mode, attachments, one chat model on the log. | XL | 1, 3 |
| 9 | 1.3.0 | Causal Record | Agent blame per hunk, provenance-gated merge, fork from any moment, and a swarm-wide time-travel timeline. | XL | 4, 6, 8 |
| 10 | 1.4.0 | Scale What Wins | A cross-provider team lead where the 1.1.0 measurements show a win, scheduled prompts across repositories, and more machines, including a PWA served by `swarmd`. | XL (estimate) | 4, 7, 8 |

Rows 8 and 9 take their epics' planned sizes, and so does the back half of row 1; the front half of row 1, rows 2 to 7 and row 10 are the maintainer's estimates.

---

## Minor Releases Before 0.15.0

- Codex adapter watch: the app-server schema marks `sandbox` in `ThreadStartResponse`, `ThreadResumeResponse` and `ThreadForkResponse` as legacy in favor of `activePermissionProfile` (the newest checked-in schema, codex-cli 0.181.0-alpha.18, read 2026-12-25); the adapter moves when it is removed. — G2 watch item

---

## 0.15.0 Thread Shell And Durable Spine

### Outcome

You work in threads instead of pages. A rail says which agent needs you and lets you answer there; a thread shows what was asked, what was done, what it cost and why; the same window holds its changes, its terminal and its ship. One to four threads stand side by side, in a dark and a light theme.

A command happens exactly once or visibly fails, survives a crash or restart, and reaches every client within bounded time and bytes. Today a reconnecting `swarmd` client replays every persisted event after its last seq however far behind it is (module doc of `crates/swarmd/src/ws.rs`), a ship attempt ends in a receipt (`ship_settled`) and an agent turn in `agent_turn_settled`, while other commands carry no command id or durable receipt, there is no effect outbox, and killing a worker signals only its shell ([Known Gaps](architecture.md#known-gaps)).

### Scope

**The front half, the thread shell.** It is built first, because it reads the log that exists and needs no schema change.

What exists at this head is a second view beside the old pages ([Threads](threads.md)): the snapshot on attach, the events of the honest log, and the rail with its sections, where an agent's request is answered in place and threads are settled, snoozed, pinned and renamed. One thread is open at a time, its record at its edge and a panel beside it that says why a step happened and who started whom, its answers in Markdown, with the queue of messages over a box whose draft lasts, and a page starts a new one. One thread can be read back to its first event, and its worktree compared with where it began, on the desktop and through the daemon: the panel draws what changed, file by file, and commits and pushes exactly what it showed. Seven pages stand beside the threads as full views: Swarm, which is the graph, Recorder, Diagnostics, Sessions, Tools, Workspace and Settings. There is a dark and a light theme, and an answer to `prefers-contrast`. Two to four tiles, a thread's terminal, what Home says of the time you were away, and the end of the old pages do not exist yet.

- A session snapshot on attach: the read-only `list_agent_sessions` command gives a client that connects late each agent's provider, model, trust tier, running turn and open questions with their deadline. Without it a reload hides Allow while Claude Code counts down to its own denial. (M)
- A rail of threads by who needs you, with every request answerable in place under one arming rule; one to four thread tiles; Home, which says what happened while you were away. The Dashboard and Workers pages, the sidebar, the top bar and the status bar go; Metrics and Logs become Diagnostics; the Flight Recorder, Sessions, Tools, Workspace, Settings and the swarm graph are full views.
- The spine: each thread's own log beside its transcript, one mark an event, with the recorded cause of any step one key away.
- The honest log: `agent_turn_requested`, `agent_turn_dispatched` and `agent_permission_resolved` events, a cancelled turn told from a failed one, the trust tier on the session, and the cause on every agent event. The log also keeps the text of the messages you type, with recognized credentials masked, for as long as it keeps anything.
- Reads for one thread: `worker_events` newest first within a byte budget, and a read-only diff of a worktree against its base commit. The browser build shows it too. (Forward from 0.18.0. W3.4 in part.)
- Complete Markdown in answers, through one renderer for untrusted text. (Forward from 1.2.0. W4.4.)
- Semantic color tokens with a dark and a light theme and an answer to `prefers-contrast`. (Forward from 0.19.0. W4.8, but for the Windows overlay icon.)
- Needs You, Working, Finished and Quiet as sections, a count in the title of every client, and desktop notifications for a question, an end and a failure. (Forward from 0.19.0. W4.2 in part.)
- A visible queue of messages held by the window, Stop And Send, and drafts that survive a restart. (Forward from 1.2.0. W4.6 in part.)
- Published budgets: the first screen, the switch to a thread, 200 threads in the rail, 13,000 items in a thread, idle CPU.

**The back half, the durable spine.**

This release is Wave 2, tasks W2-T00 to W2-T21 with W2-T01b.

- The plaintext exposure gate exists at this head (`crates/swarmd/src/exposure.rs`): `swarmd` serves plain `ws://` to loopback connections, to private IPv4 ones (RFC 1918 and `100.64.0.0/10`, which holds IPv4 tailnet addresses) only with `--allow-plaintext-lan`, and to public ones never, judging each connection by both of its ends. This release proves it on the integrated tree and the CI matrix. — W2.A (W2-T02)
- Writer group commit, for burst throughput and a shorter shutdown drain (the per-commit flush already meets ADR-0039's 5 ms gate, so it is not a latency fix), and schema v3 with upcasters and a pre-migration copy of the database. — W2.B (W2-T03, W2-T04)
- Command identity: client-minted `commandId`, durable receipts, a retry returns the stored receipt. — W2.C (W2-T10)
- Pure projection with sequenced snapshots and `list_*` reads. — W2.D (W2-T11)
- Durable effect outbox, readiness gate and startup reconcile. — W2.E (W2-T12)
- Bounded wire: gap measured before replay, one snapshot frame instead of an unbounded tail, per-connection byte cap; each live event serialized once for every socket, with a bench at 1, 8 and 32 receivers. — W2.F (W2-T13, W2-T14)
- Terminal bytes on their own channel with a bounded scrollback ring; process-tree kill of a terminal's shell per OS (a job object on Windows; on Unix a walk over the shell's session and its descendants). Children with pipes (both providers, git) have theirs: a job object on Windows, a process group on Unix. — W2.G (W2-T07, W2-T15, W2-T20)
- Typed command contracts that generate the Zod schemas and the `docs/api.md` tables, checked in CI. — W2.H (W2-T05, W2-T17)
- Injectable clock and ids, no waiting sleeps in tests, committed benches and `pnpm perf` budgets, writer, per-worker and event-log size metrics (row count and payload bytes per event type). — W2.I (W2-T06, W2-T09, W2-T18, W2-T19)
- Retention anchored on snapshots, with incremental vacuum; event logs created before the auto_vacuum pragma (0.14.0 and earlier) get one full VACUUM, skipped when free disk is under twice the file size. — W2.J (W2-T16)
- Truthful provider status: exit cause and stderr tail on `agent_session_exited`; provider session and message ids on every turn event. — W2.K (W2-T01b, W2-T08)
- Deferred into this release from Milestone 0: the ship guard across remounts and a second tab (durable receipts), and the cold-start event lost before the listener attaches (seq handshake; on the desktop a native `subscribe_events(afterSeq, channel)` command replays and registers under one lock and streams on a `tauri::ipc::Channel`, measured with the `tracing` feature before and after). — G5, G4 follow-ups
- Not in this release: TLS, pairing and scoped tokens (1.0.0); reopening a thread whose process has gone (0.16.0); parent links between Claude Code and Codex threads (0.17.0); telemetry that leaves the machine.

### Acceptance Evidence

- A question asked before a reload is answered after it, over Tauri IPC and over `swarmd --serve-ui`, for Claude Code and for Codex.
- Two presses of Allow 150 ms apart on a command longer than its box leave the request open, by pointer, Enter and key, in Chromium and WebKit.
- A log written by 0.14.1 folds to the same threads before and after the upgrade.
- Every budget of the front half is met on named hardware and published in `docs/performance.md`.
- axe reports zero violations in every view in both themes, and a screen reader hears a thread start to need you once.

Wave 2 design acceptance A1-A9, condensed:

- A plaintext LAN bind exits non-zero without `--allow-plaintext-lan`, and tailnet binds still require the existing token.
- A retried `commandId` after a mid-call disconnect returns the stored receipt and exactly one effect exists.
- A crash during a queued effect: on restart a replay-safe effect (a leased `git_push`) is requeued and a process-bound one is terminalized with a durable reconcile event.
- A client far behind receives one snapshot frame under 1 MiB, then live events.
- A burst of 20 producers × 50 persistent agent events commits in at most 1/50 of the ungrouped transaction count (commit-hook count).
- A v2 log upgraded through the upcasters folds to the same projection as the live run; a failed migration rung leaves the pre-migration copy byte-identical.
- Zero waiting sleeps in tests (CI grep gate); `pnpm perf` passes every budget; the README publishes the measured installer size, idle memory and cold start.
- The generated contracts and `docs/api.md` tables are byte-identical to a fresh generation.
- Killing a worker whose shell spawned a grandchild leaves no live descendant, and the worktree removal succeeds.
- The Windows and macOS runs of these tests stay unverified until the owner approves CI runs or a WSL cross toolchain (Wave 2 design section 9).

### Risks And Open Decisions

- Q2: how Windows PTY children join a job object. Windows makes the children with pipes in theirs, which is an attribute of the start; `portable-pty` starts the shell itself and takes no attribute from its caller, so what a shell starts first would be outside a job that it is put in afterwards. It needs a start in `portable-pty` that names the job, or a pseudoconsole of our own. Until then a Swarm that is killed within milliseconds of a shell's start can leave that shell and its `conhost.exe` running, which keeps the worktree's folder in use until somebody ends the shell; a shell that was already up ends with its terminal.
- Q5: observability stays local; no telemetry leaves the machine unless the owner adopts opt-in telemetry.
- Q11: whether to adopt pnpm's `permissions` setting.
- Q12: Tauri 3 alpha bumps land in their own commit at the release open.
- Unnumbered owner decision: CI runs or a WSL toolchain to prove Windows and macOS behavior in-release.
- Risk: the projection fold adds latency to every event; the writer bench measures it before and after.
- Risk: typed messages rest in the log for its whole retention (decided 2026-12-25). Recognized credentials are masked, and masking knows patterns, not meaning.
- Risk: the browser build shows a worktree's diff (decided 2026-12-25), which sends file text to a remote client. What Ship would refuse is named and never sent.
- Risk: the front half's `agent_send_turn` is rewritten once by the command-identity work of the back half; its events keep their shape.

---

## Minor Releases Before 0.16.0

- Dependency refresh, including the newest Tauri 3 pre-release. — AGENTS.md rule, Q12
- Tune the Wave 2 defaults (snapshot cadence, 30-day / 512 MiB retention, 1 MiB terminal ring) from measured numbers. — Wave 2 design section 13
- Worktree upgrades: branch from the fetched remote tip, non-fatal submodule init, project setup scripts on worktree create, temporary branch names renamed under the repo lock, `.worktreeinclude` files copied on create (which trust tiers receive them is decided in that change, because such files usually hold secrets) (S each). — W3.9
- `swarmd status`: bind address, the classes served, token file location and age, service state and version, read from local files and flags; no new route. (S)
- A read-only Swarm MCP slice for Claude Code and Codex workers: fleet status (from `list_workers` and `get_metrics`) and read a worker (its `list_workers` entry and its persisted events, read with `worker_events`), generated from the command registry and limited to commands whose `RemotePolicy` is `Allowed` (`crates/swarm-core/src/commands/mod.rs`). It adds a surface and changes no stored log, wire frame or command contract: every tool calls a command that 0.15.0 already has and adds no event type or command, and what it returns is what an authenticated remote client may already read. Serving it to Codex workers amends [ADR-0038](adr/0038-agent-provider-trust-model.md)'s rule that a worker's private `CODEX_HOME` config has no `[mcp_servers]`; Claude workers run `--strict-mcp-config`, which takes the slice's config the same way. It ships behind the per-CLI byte budget file `crates/swarm-core/src/agent/instruction-budget.json`, extended with tool-list bytes before any tool ships. The in-band MCP shapes for each CLI are spiked against the installed CLI before the design is fixed, and the slice is accepted when a Claude worker and a Codex worker each call the status tool (fixture-driven adapter tests). Write tools, approvals and secret requests stay in 0.17.0. — W3.1
- A first-run Welcome page on commands that exist at this head: `agent_probe` once per provider reports each CLI's availability, version and sign-in state, `validate_repo_root` checks the chosen directory and `write_config` saves it as `default_repo_root`, and `agent_spawn` starts the first worker; no new command. (M)

---

## 0.16.0 Recoverable Jobs

### Outcome

One durable job from submission to completion: it survives a crash or restart, resumes from durable state, and never repeats an external effect blindly. This release is M1.

### Scope

- Entities Project, Objective, Job, Assignment, Attempt, Operation, Artifact, Review, GateRun, Decision, Budget and Lease, with transitions enforced in Rust. — M1
- Durable intent recorded before any subprocess or git effect; idempotency keys; ambiguous external results reconciled by reading external state. — M1
- Leases with expiry and fencing tokens; capped backoff with jitter; restart reconcile that expires leases and resumes only authorized, unpaused jobs, never replaying shell commands. — M1
- Crash and power-loss fixtures prove the event log's durability setting, not only process-crash recovery. — M1
- One provider end to end: a vertical demo on deterministic stubs, then a small real-provider canary. — M1
- Threads that outlive their processes: release an idle agent and reopen it with the same conversation, trust tier and worktree, inside a run and after a restart; title, pin, settle, snooze and seen marks kept by the server and the same on every client; Delete, which finds the worktree and a Codex home after a restart and never forces a worktree with unsaved work.
- The server's queue of messages can be listed, reordered and taken back, over the outbox rows of 0.15.0. (Forward from 1.2.0. W4.6 in part.)

### Acceptance Evidence

- Crash fixtures at every boundary (process killed before intent, after intent before effect, after effect before record) each recover to one consistent state.
- The canary run's receipt binds the tree hash and the provider CLI version.
- A thread released before a restart is reopened after it, answers from its earlier context, and takes its trust tier from the server's record, never from the client.

### Risks And Open Decisions

- Retries stacked on provider SDK retries are forbidden by design.

---

## Minor Releases Before 0.17.0

- Dependency refresh. — AGENTS.md rule
- Hardening from the canary: any crash fixture that fails in the field becomes a test before the next major. — M1

---

## 0.17.0 Governed Organization

### Outcome

Agents drive Swarm through scoped tools, managers split work into child assignments, and a reviewer other than the author accepts the exact tree. This release is M2 with W3.1, W3.2 and W5.5.

### Scope

- Write tools on the read-only Swarm MCP slice (fleet status and read a worker, shipped before 0.16.0) so Claude Code and Codex workers can call Swarm: hand off, spawn, kill and ship through approvals; approvals move server-side so they also bind remote clients and agents; secret requests; per-worker read scopes. The tool list stays inside the per-CLI byte budget. The cause each tool call records is what fills a thread's family in the shell. — W3.1
- The Anthropic API key is in the OS keychain at this head (`crates/swarm-core/src/secrets/`), with owner-only `swarm-secrets.json` as the fallback for a host with no keychain, such as a headless `swarmd`. This release proves it on the CI matrix. — W3.2 (Q6)
- Persisted role assignments with the effective model, effort, tool and credential scopes of each. — M2
- Manager plans create child assignments; the bus delivers and acknowledges; admission limits and cost reservations before launch; a pause contract. — M2
- Reviewer identity distinct from the author; acceptance bound to the exact tree; a bounded rework loop. — M2
- Architecture decisions with supersession, retrieved into briefs; research and maintenance jobs. — M2
- Handoff on the bus, with chains tied to the calling turn's seq. — W5.5

### Acceptance Evidence

- A tool call's event cites the calling turn's seq.
- An unapproved spawn from an agent cannot act.
- Worker A's token cannot read worker B when its scope says no.
- After migration `swarm-config.json` holds no key.
- An acceptance recorded against one tree is refused for any other tree.
- The author cannot be its own reviewer.

### Risks And Open Decisions

- N4: default agent tool rights. The judge default lets a worker read the fleet, read itself and hand off; spawn, kill and ship need approval.

---

## Minor Releases Before 0.18.0

- Dependency refresh. — AGENTS.md rule
- Template-aware PR prose from the base tree, commit-style policy, generation off the webview so headless `swarmd` works, provenance in git notes. — W3.10 (Q4)

---

## 0.18.0 Review And Ship

### Outcome

You see, comment on, rewind and ship each worker's changes as a pull request, with every hunk tied to the event log, and agents from the ACP Registry run as workers. This release is the remainder of Wave 3 with W6.1 and W6.2.

### Scope

- Turn checkpoints as hidden refs, with a deny-list that keeps secrets out of checkpoint objects. — W3.3
- Line comments on the diff that become composer context, the diff of one turn from its checkpoints, and each hunk linked to the seq that wrote it (the read-only diff of a whole thread is 0.15.0). — W3.4
- `swarm-forge` crate: GitHub first, reuse-or-create pull requests whose body carries the full Causal Record; the compare page stays as the fallback. Push destinations are immutable and PR creation binds to receipts (a push already binds its commit sha, and the compare receipt already comes from the recorded push). — W3.5, M4
- PR watch reactor, started by agents through the `swarm_watch_pr` tool: failing checks, remarks and conflicts wake the worker within fixed caps. — W3.6
- Rewind a worker's files to a checkpoint, never touching another worker's tree. — W3.7
- Cross-worker conflict radar before either worker ships. — W3.8
- Git quick actions, merge actions and "Fix In A Worker", each re-checking the expected head before writing. — W3.11
- Remove the deprecated `worker_output` event variant. — Wave 2 design section 3.2
- An ACP adapter (Agent Client Protocol, https://agentclientprotocol.com) with raw frames in the log; each ACP agent runs under the credential scopes of its role assignment (0.17.0). — W6.1
- An installer for agents from the ACP Registry. An agent shipped as a binary archive installs only with its `sha256` verified; the registry's format makes that field optional, so a binary without it is refused unless the user opts out. `npx` and `uvx` agents install at their exact pinned package version. — W6.2

### Acceptance Evidence

- A mid-turn `git pull` does not appear in the turn diff.
- A deny-listed file never enters a checkpoint object (`git cat-file` test).
- A hunk opens the seq that wrote it (end-to-end on fixture data).
- A PR body carries the Causal Record, and the PR number and URL are in the log.
- A failing check wakes the worker once, and a head move resets the counters.
- Rewinding A never touches B's tree.
- Two workers editing one hunk get the conflict event before either ships.
- Gemini CLI (an `npx` agent in the ACP Registry) installs at its exact pinned version and runs a turn, and a binary-archive agent installs with its `sha256` verified.
- A cancelled ACP turn settles cancelled with every permission answered.

### Risks And Open Decisions

- Q4: the trailer policy.
- Hidden-ref growth (retention covers it).
- Forge API drift.
- ACP protocol churn.

---

## Minor Releases Before 0.19.0

- Dependency refresh. — AGENTS.md rule
- Codified taste: more Biome GritQL rules for house patterns (the raw-OKLCH rule exists at this head) and a suppression-reason gate. — W4.14 (Q1)

---

## 0.19.0 Accountable Operations

### Outcome

You see what every attempt costs, every resource is bounded, and the job, review and cost views stay usable at 30-40 workers. This release is M3 with W4.1 and W4.9 and what is left of W4.2, W4.3 and W4.8.

### Scope

- A unified attempt ledger with cache categories and an authoritative / estimated / unknown status on every amount; reservations and hard ceilings. — M3
- Usage limits with scheduler deferral at window exhaustion, and cost per merged hunk; live model discovery replaces the hard-coded catalog; provider limit frames (Claude `rate_limit_event`, Codex `account/rateLimits/updated`) are captured from the pinned CLIs into fixtures first, then persisted as one `provider_limit` event with its reset time, and `agent_turn_settled` gains a closed failure class. — W4.9
- Disk and byte quotas, paged transcripts, retention and export; app-wide daemon limits; replay watermarks. — M3
- Capability metadata authoritative at every control. — M3
- Typed routes with deep links, and feature folders. — W4.1
- An OS notification that opens the turn it is about. — W4.2
- A conversation-only mode that hides tool rows but never a pending approval or a failed call. — W4.3
- A Windows overlay icon carrying the attention count (absent at this head; see [Known Gaps](architecture.md#known-gaps)). — W4.8
- Job overview, review queues, cost view and evidence inspector; accessibility and 30-40 worker layouts. — M3

### Acceptance Evidence

- A notification deep-links to a worker's turn (end-to-end).
- The scheduler defers on an exhausted window and resumes at its reset.
- axe reports zero violations on every route, and focus order is tested for the inbox and composer.
- A layout test renders 40 workers within the frame budget (measured).
- Every cost figure shows its status.

### Risks And Open Decisions

- N1: whether localization is in scope; if it is, strings are extracted during the feature-folder move.
- Q5: the usage ledger stays local.
- Routing churn across the folder move.

---

## Minor Releases Before 1.0.0

- Dependency refresh. — AGENTS.md rule
- Docs truth sweep: every `docs/*.md` page re-measured against the release candidate head. — AGENTS.md Docs rule

---

## 1.0.0 Release Evidence

### Outcome

Signed, notarized installers with attestations you can verify, scoped remote access, and safe updates. This release is M4 with W5.4, W7.1, W7.4, W7.5, W7.8, W7.9 and W4.13.

### Scope

- Scoped remote sessions: `swarmd pair` (QR, one-time code, revocation), per-scope remote policy, a token-checked status route with live connection counts, TLS with the certificate's SPKI hash in the pairing URL. Today the token is the only authentication and the transport is plain `ws://` ([The Daemon](daemon.md)). — W7.1, M4
- Process isolation per attempt and scoped credentials; the provider binary identity recorded per attempt. — M4
- Authenticode signing on Windows and Developer ID signing plus notarization on macOS; arm64 Linux and Windows builds; install scripts. Today release artifacts carry Tauri updater signatures and build-provenance attestations (`.github/workflows/release.yml`), with no Authenticode signing or Apple notarization. — W7.8, M4
- The desktop updater installs and relaunches through the cleanup hook; `swarmd` self-update with a database snapshot and trial / commit / rollback. — W7.5, W7.4
- An SBOM for every artifact and checksums for the installer bundles (`swarmd` binaries already publish `.sha256` files); backups. — M4
- Signed attestations over a seq range and tree hash, verified by `swarm verify`, signed with a per-installation key in the OS keychain or the user's git SSH signing key, never the updater key. — W5.4
- Release train: an opt-in nightly channel on a second updater endpoint, stable promotes a nightly SHA, a bundle smoke test per runner, and `tauri-driver` end-to-end on Windows and Linux (the design in [End-to-End Testing](e2e.md), not built today). — W7.9
- User documentation (getting started, workers, ship, remote) beside the reference. — W4.13

### Acceptance Evidence

- A phone or second machine pairs and watches one worker with a scope that cannot spawn.
- `swarm verify` returns OK on a PR body and detects a one-byte tamper.
- No attestation path can read the updater key (test).
- A failed trial update restores the log byte for byte.
- SmartScreen and Gatekeeper show no warning on the signed installers.
- Native Windows, macOS and Linux checks run on CI runners.

### Risks And Open Decisions

- Q5: crash reports are opt-in.
- Q6: key storage and recovery.
- Signing identities are owner-held.
- Whether 1.0 ships on a Tauri 3 pre-release (owner decision, unnumbered).

---

## Minor Releases Before 1.1.0

- Dependency refresh. — AGENTS.md rule
- Fixes from release evidence: any check that fails on a native runner becomes a gate. — M4

---

## 1.1.0 Measured Value

### Outcome

Published measurements of single-agent versus governed runs on a fixed task corpus, from a developer pilot. This release is M5.

### Scope

- A fixed task corpus. — M5
- Three arms run at fixed spend and fixed deadline: the single strongest agent, a governed controller, and a controlled runtime change. — M5
- Metrics: accepted task rate, escaped defects, wall time, cost per accepted change, intervention minutes and recovery success. — M5
- A hard-case suite: lost process, duplicate event, expired lease, rate limit, exhausted budget, full disk, malformed hook output, prompt injection in a log, conflicting worktrees, ambiguous external result, candidate changed after approval, paused job timer, malicious dependency script. — M5
- A developer pilot; the scope of any paid layer is decided from pilot evidence. — M5 (and the design review's measurement rule)

### Acceptance Evidence

- Published distributions per arm, with the corpus, seeds and tree hashes so anyone can rerun them.
- Every hard case has a recorded outcome.

### Risks And Open Decisions

- The result may favor the single agent. Then 1.4.0 builds no cross-provider team lead.

---

## Minor Releases Before 1.2.0

- Dependency refresh. — AGENTS.md rule
- Act on the measurement: defaults change toward the arm that won. — M5

---

## 1.2.0 The Agent Surface

### Outcome

Full provider fidelity in the conversation: composer, plan mode, attachments, one chat model on the log. This release is the remainder of Wave 4.

### Scope

- Keybinding engine. — W4.5
- Composer: `@file` mentions, slash commands, image paste, steer, permission-mode picker, effort, and a context figure for Claude Code (its result usage sums the turn's internal requests, so it needs the last request's usage from the assistant lines; Codex's figure is in 0.15.0). — W4.6
- Provider contract: capabilities matrix, attachments, five-way permission decisions, steer, fresh session in the same worker and worktree (a persisted `session_reset` event), typed file-change / command / plan blocks, plan mode with structured questions, and Codex re-verified at the newest app-server at every bump: the checked-in schemas (0.180.0, 0.181.0-alpha.18) and the method-name drift test exist at this head, with `VERIFIED_CODEX_VERSION` 0.181.0-alpha.18. — W4.7
- One chat model: retire the webview Anthropic chat into a Rust adapter and close its CSP opening. — W4.10
- Import or fork existing Claude Code / Codex CLI sessions into a worker. — W4.11
- MCP Apps rendering in a sandboxed frame. — W4.12
- Multi-instance providers and a replay corpus. — W4.15

### Acceptance Evidence

- A Codex file edit renders as a unified diff.
- Claude plan mode yields a plan card, and a structured question is answerable.
- No `@anthropic-ai/sdk` import remains in `src/`.
- The provider replay corpus passes for each provider.

### Risks And Open Decisions

- Composer scope creep.
- If retiring the webview chat removes a command contract, this release ships as 2.0.0 (see How To Read This).

---

## Minor Releases Before 1.3.0

- Dependency refresh. — AGENTS.md rule

---

## 1.3.0 Causal Record

### Outcome

Agent blame per hunk, provenance-gated merge, fork from any moment, and a swarm-wide time-travel timeline. This release is Wave 5 without W5.4 and W5.5.

### Scope

- Agent blame per hunk and provenance-gated ship. — W5.1
- Fork-at-seq: a new worktree from the checkpoint plus a provider-native fork at the recorded message; cross-provider by injecting a summarized transcript; recorded tool results are never replayed. — W5.2
- The provenance graph hydrated from the log (today only who started whom comes from it, see [Known Gaps](architecture.md#known-gaps)), standing at the time the timeline's playhead is on. The timeline exists: the read-only [Flight Recorder](recorder.md) shows every worker over the persisted log and the swarm at any moment of it, with recorded causes apart from inferred ones. It starts nothing: a fork from a moment is W5.2, blame is W5.1. — W5.3
- Graph-timeline sync and a ship-readiness strip. — W5.6

### Acceptance Evidence

- Every hunk in a shipped PR shows its seq.
- A policy violation blocks the push with a cited seq.
- A fork at seq N on Claude resumes at message N, and its first checkpoint equals the source's.
- The provenance graph after restart equals the graph before.

### Risks And Open Decisions

- Provider fork APIs change.

---

## Minor Releases Before 1.4.0

- Dependency refresh. — AGENTS.md rule

---

## 1.4.0 Scale What Wins

### Outcome

A cross-provider team lead where the 1.1.0 measurements show a win, scheduled prompts across repositories, and more machines, including a PWA served by `swarmd`. This release is W6.3 and W6.4 with W7.2, W7.3, W7.6 and W7.7.

### Scope

- Cross-provider team lead with tasks, claims and handoffs as events. — W6.3
- Scheduled prompts and multi-repo. — W6.4
- Desktop as a client of several environments (WSL and remote side by side). — W7.2
- SSH launcher. — W7.3
- A real Windows service; `swarmd` runs as a per-user logon Scheduled Task today ([ADR-0029](adr/0029-windows-daemon-logon-task.md)). — W7.6
- A PWA served by `swarmd`, reached over Tailscale or SSH on the existing token, comes first; no relay (iroh P2P, a user-owned tunnel) is built before pairing exists (1.0.0). — W7.7 (Q7 and Q8, decided 2026-12-01)

Gate: the cross-provider team lead (W6.3) ships only if the 1.1.0 measurements show the governed, multi-agent arm wins for its workload; the scheduled-prompt and machine pieces do not depend on it.

### Acceptance Evidence

- A three-provider team produces one log with cross-provider causal edges.
- A scheduled prompt survives a restart, stores its model and effort, resolves its base ref when the run starts (a missing branch ends that run with a named error), offers a fresh session, and links each run to its worker.
- The desktop attaches to a WSL `swarmd` and a remote `swarmd` in one session.
- The Playwright WebKit project passes against the PWA.

### Risks And Open Decisions

- Q10: monorepo shape.
- N4: whether autonomous team leads may spawn without approval.

---

## Not Scheduled

- Frontier items stay unscheduled until their owner question is answered, then each gets its own design: child-webview preview pane; CEF flavor versus headless Chrome (Q3); auto-verify preview loop; server-side terminal state with prompt boundaries in the log; container isolation; window capture. — Wave 8
- A relay for remote reach (iroh P2P or a user-owned tunnel) and a Tauri 3 mobile shell stay unscheduled: a mobile shell is weighed only after the PWA (W7.7), and a relay not before pairing (1.0.0) exists. — W7.7 (Q7 and Q8, decided 2026-12-01)
- Voice input stays in the backlog. — capability matrix

---

## What This Roadmap Does Not Promise

- No dates: sizes are effort estimates for one focused lane, and no release has a calendar date.
- No revenue, subscriber, valuation or pricing figures: none has evidence behind it (2026-10-12 audit).
- Not that more agents are better: 1.1.0 measures the single strongest agent against a governed controller and a controlled runtime change at fixed spend and deadline, and 1.4.0 builds the cross-provider team lead only if the governed arm wins.
- Not that third-party CLIs, protocols or the Tauri 3 pre-release stay stable: each release re-verifies them.
- Not Windows or macOS behavior that only CI runners can prove until those runs exist.

---

## Sources

- Repository at the v0.14.1 tag, read 2026-12-01: `package.json` (version 0.14.1), `Cargo.toml` (`[workspace.package]` version), `CHANGELOG.md` `[0.14.1]`, `.peak-modern-holds.json`, `docs/architecture.md` (Known Gaps), `docs/daemon.md`, `docs/e2e.md`, `docs/updater-keys.md`, `docs/adr/README.md` (ADRs 0001-0040), `docs/adr/0029-windows-daemon-logon-task.md`, `docs/adr/0038-agent-provider-trust-model.md`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `crates/swarmd/src/ws.rs` (module doc), `crates/swarm-core/src/config.rs`, `crates/swarm-core/src/agent/codex.rs` (module doc: verified against codex-cli 0.174.0-alpha.15).
- Planning record (not in this repository): the Waves 2-8 roadmap (2026-10-10); the Wave 2 durable-spine design and plan (2026-10-10); the thread shell's design brief, judgment and build outline (2026-12-25); three external reviews pasted by the owner (a design review, an audit and an implementation roadmap with milestones M0-M5, 2026-10-12); the integration log and reports G1-G7 and G9 (2026-10-13).
- Owner decisions of 2026-12-01 (not in this repository): the ACP adapter and registry installer in 0.18.0; a read-only Swarm MCP slice as a minor behind a committed per-CLI byte budget; a PWA first for remote reach and no relay before pairing; repository instructions for Claude workers as a size-counted append; a commissioned light-theme design direction; a first-run Welcome page.
- codex-cli 0.180.0 and 0.181.0-alpha.18 app-server schemas, checked in under `crates/swarm-core/tests/fixtures/codex/schema/` (the 0.163.0-alpha.5 schema of 2026-10-13, G2, first marked `sandbox` legacy).
- Agent Client Protocol, fetched 2026-10-13: https://agentclientprotocol.com/overview/introduction, https://agentclientprotocol.com/get-started/registry, https://agentclientprotocol.com/get-started/agents, https://raw.githubusercontent.com/agentclientprotocol/registry/main/FORMAT.md ("Each binary distribution may include a `sha256` …").
