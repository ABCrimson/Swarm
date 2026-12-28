# ADR-0040: A kill stops the provider session first, behind a closing fence

- **Status:** Accepted
- **Date:** 2026-10-13

## Context

`kill_worker` used to remove the worker, reap its shell and `git worktree remove` its checkout, and
only then shut down the worker's agent session. An approved provider turn kept running against a
checkout that was being removed. An attach racing the kill (`agent_spawn`'s handshake takes up to
30 s) noticed the kill only after its handshake, so `kill_worker` could return while that attach's
provider process was still alive. Nothing marked the worker as being killed, so a new attach or turn
in that window was accepted.

## Decision

- **The session goes before the worker.** `kill_worker` runs, in order: mark the worker closing and wait for
  attaches and sends in flight; end the worker's messages that wait in the scheduler's queue; remove and shut
  down the session (the provider and its process tree are stopped and the provider is reaped; a failed
  shutdown is logged and never changes the kill's result); wait for any other shutdown of that session still
  running; `do_kill_worker` (shell, then worktree, unchanged); clear the mark, which travels into the blocking
  kill task so a cancelled kill cannot clear it early; once the worker is gone, delete its private Codex home
  (best-effort, a failure is logged).
- **A per-worker fence in `AgentSessionRegistry`.** An attach holds an `AttachPermit`
  (`begin_attach`) from before its handshake until it has registered its session through
  `AttachPermit::insert`, the only registration path. `begin_close` marks the worker closing, then
  waits on a `tokio::sync::watch` count until every permit has dropped, and returns a `ClosingGuard`
  that clears the mark on drop, also when the kill is cancelled. An `agent_send_turn` holds a `SendPermit`
  (`begin_send`) from before its message is written down until it is queued, and `begin_close` waits for those
  the same way, so no message is written down behind the kill's back. A closing count, not a flag, lets
  overlapping kills of one worker each clear only their own mark.
- **Every session stop is counted.** A session leaves the registry only through `take_session`,
  which removes it and counts a `SessionStop` under the worker's fence, or by being replaced in
  `AttachPermit::insert`, which counts a `SessionStop` for the replaced session and drops it when
  that session's background shutdown ends. A stop derefs to its session and is dropped once its
  shutdown ends. `wait_stopped` waits for the count to reach zero,
  so a second kill, or a kill racing `agent_shutdown`, never touches the worker while the first
  shutdown is still running.
- **Closing is a typed refusal.** While closing, `begin_attach`, `AttachPermit::insert`, `get` and
  `ensure_open` fail with `AppError::WorkerClosing` (``Worker `<id>` Is Closing``), so a new attach,
  `agent_send_turn` admission, turn dispatch, `agent_cancel` and `agent_permission_respond` are
  refused. An attach whose registration is refused shuts its own session down while still holding
  its permit, so its `agent_session_exited` precedes `worker_killed`.
- **A kill ends what the provider leaves running.** `kill_worker` ends the session with `AgentSession::kill`,
  not `shutdown`: an idle CLI exits by itself when its stdin closes, and a command that it put behind would write
  on in a checkout that is being removed. A `swarmd` that stops takes its workers away the same way, through
  `stop_worker`, but shuts their sessions down: an editor that a command opened is not the daemon's to end
  ([ADR-0014](0014-piped-stdio-for-json-providers.md)).
- **`Runtime::shutdown`** marks every worker closing first and keeps the marks until the event engine has
  drained, then stops each worker's session the same way (drain, end what waits, remove, shut down) inside its
  existing timeout, without killing the worker.

[ADR-0008](0008-worktree-removal-never-forces.md) stays in force: the worktree step is unchanged, and
stopping the provider first also means no provider process holds the checkout as its cwd during
removal.

Pinned by `test_kill_worker_stops_the_provider_session_before_removing_the_worktree`,
`test_kill_worker_preserves_a_dirty_worktree_with_a_session_attached` (`commands/worker.rs`),
`test_an_attach_on_a_closing_worker_is_refused_before_its_cli_starts`,
`test_a_kill_cancels_a_claude_code_attach_mid_handshake`,
`test_a_kill_cancels_a_codex_attach_mid_handshake`,
`test_two_kills_during_an_attach_both_resolve_and_leave_the_registry_clean`,
`test_a_session_whose_handshake_finishes_as_the_kill_begins_is_stopped_once`,
`test_a_worker_attaches_again_after_a_closing_cancelled_its_attach`,
`test_a_kill_stops_a_codex_session_that_attached_before_it` (`commands/agent.rs`),
`test_a_second_kill_waits_for_the_first_kills_session_shutdown`,
`test_kill_worker_waits_for_an_agent_shutdown_in_progress` (`commands/worker.rs`), the fence tests in
`agent/registry.rs`, and
`test_execute_turn_for_a_closing_worker_synthesizes_an_error_receipt` (`agent/scheduler.rs`).

## Consequences

- When `kill_worker` returns, no session of the worker is registered, still handshaking or still
  shutting down, and no message waits for it.
- A kill waits for session teardowns, never for a handshake (the amendment of 2026-12-01), and at most 250 ms
  for a message that a slow log has not taken yet (the amendment of 2026-12-25): a Claude Code session gets a 3 s stdin-EOF grace before its CLI is
  killed, a Codex session 1 s plus its process-tree kill, and a kill of a Codex worker then waits up
  to 10 s for the worker's home to be released and tries up to 5 s to delete it (200 ms when the daemon
  stops). `swarmd`'s `STOP_WORKERS_TIMEOUT` (40 s) covers that; a daemon stop that outlasts it gives up on
  the kill and leaves that worker and its worktree unreconciled.
- A kill dropped mid-shutdown (its future cancelled, as a `swarmd` stop that times out does) releases
  its `SessionStop` at once, while the Claude Code teardown may still be reaping the process, so a
  second kill's `wait_stopped` can return before that process is gone. The amendment of 2026-12-01
  says what stays open.
- During a kill, cancelling a turn or answering a permission request for that worker fails with
  `WorkerClosing`; the kill's session shutdown settles any turn in flight. A message still queued is
  ended by the kill, before the session is stopped, as "The Worker Was Killed Before This Message Was Sent".
- The fence covers kills that go through `kill_worker`. `do_kill_worker` itself knows nothing of
  sessions, so a future caller of it must close the worker first.

See [Workers and PTYs](../architecture.md#workers-and-ptys).

## Amended 2026-10-13

`swarmd`'s `STOP_WORKERS_TIMEOUT` is 40 s (`crates/swarmd/src/main.rs`), and `TimeoutStopSec` in
`swarmd.service` and `ExitTimeOut` in the launchd plist are 180 s, which also covers the event drain's
120 s ceiling (see the 2026-10-14 amendment to [ADR-0039](0039-event-log-flushes-every-commit.md)). The
Windows Scheduled Task still stops without a graceful window. The reaping of a process whose kill was
dropped mid-teardown remains an open follow-up (see the amendment of 2026-12-01).

## Amended 2026-10-14

The kill-on-drop guard around the Claude Code handshake exists (see the 2026-10-14 amendment to
[ADR-0038](0038-agent-provider-trust-model.md)): a dropped `spawn` future kills and reaps its CLI.

## Amended 2026-12-01: a kill abandons an attach in flight

The closing mark cancels the handshake instead of waiting for it. The fence's closing count is a
`tokio::sync::watch` channel, and an attach runs `adapter.spawn` through
`AttachPermit::unless_closing`, a biased `tokio::select!` of the spawn future against the count leaving
zero. When `begin_close` raises the count, the attach drops the unfinished spawn future, which kills the
CLI it started, and rejects with ``Worker `<id>` Is Closing``. No `agent_session_started` is emitted
for it, so the event log, and with it replay and `seq`, has nothing to undo. A worker already closing is
refused before the spawn future is polled. A spawn that finishes in the same poll in which it sees the
closing wins the race: its session comes back, `AttachPermit::insert` refuses it, and the attach shuts it
down while its permit still holds the kill, so the log holds its `agent_session_started` and its
`agent_session_exited`, both before `worker_killed`, as the Decision above describes. A kill therefore
waits only for that teardown or for a registration, never for a handshake. The same holds for `Runtime::shutdown`, which closes workers through `begin_close`.

A watch on the existing count, not a `tokio_util::sync::CancellationToken` per worker, because a close
can be abandoned (a dropped kill future clears its mark) and the worker reopens, which a cancelled token
cannot express, and because the count is already the single source of truth that `begin_attach`,
`insert`, `get` and `ensure_open` read.

Both providers' `spawn` futures are drop-safe at every point. The child is started on the blocking
pool and guarded on the blocking thread before it is sent, so a dropped caller's child is stopped there.
Claude Code's guard kills the CLI's process tree (no tool call has run before the handshake ends, but a
hook of its own can); from the handshake on, a dropped Codex spawn arms a teardown with no grace that kills the process tree at
once rather than after the 3 s stdin-EOF grace a shutdown grants. Nothing is emitted. Either way the
child is reaped in the background.

So the kill waits for that reap before it touches the worktree the child runs in. Each adapter counts a
worker's children in `agent::child_leases`: a lease is taken inside the spawn future before the start is
queued on the blocking pool, travels with the child, and drops only after the child is reaped (or when
no child was started). `begin_close` returns once the attach has ended, that is once its spawn future
is dropped, so from there the attach can take no new lease, and a child it was still starting (its
blocking task still in `homes.prepare` or process creation) already holds one. After `wait_stopped`,
`kill_worker` waits up to 10 s for the worker's leases in both adapters to reach zero, and only then runs
`do_kill_worker`, which removes the worktree. A reap that outlives the bound is logged and the kill
goes on. Deleting a Codex worker's private home waits on the same leases (again up to 10 s, then the home
stays until the next start deletes it).

What stays open from the Consequences: a kill dropped mid-shutdown still releases its `SessionStop`
while the Claude Code teardown may be reaping.

Accepted limits at runtime shutdown, which drops a queued blocking task unrun:

- A Codex child abandoned while it is still being started (`stop_unclaimed`) is still killed: its stop
  is armed with a fallback that kills the child's process tree by a system call that waits for nothing, so
  the app-server behind npm's `codex.cmd` shim goes with it. Claude Code's guard kills the CLI's tree
  before it queues the reap. Either child stays a zombie until the process exits.
- A Codex child abandoned after its handshake started is torn down by a task `abandon_on_drop` spawns on
  the runtime, and that teardown stops the child's tree, reaps the child and only then releases its
  lease, all in one `spawn_blocking` task. Shutdown waits for that task once it runs; when it drops the
  task still queued, the child is neither killed nor reaped, and its lease is released.

Pinned by the `commands/agent.rs` tests listed in the Decision, `test_a_closing_abandons_a_handshake_running_under_unless_closing`,
`test_unless_closing_never_polls_a_handshake_on_a_closing_worker`,
`test_unless_closing_fails_closed_when_the_fence_is_gone`,
`test_unless_closing_never_polls_a_ready_handshake_when_the_fence_is_gone`,
`test_a_handshake_finishing_as_the_closing_begins_hands_its_session_back` (`agent/registry.rs`),
`test_a_kill_reaps_an_abandoned_claude_code_cli_before_removing_its_worktree`,
`test_a_kill_reaps_an_abandoned_codex_app_server_before_removing_its_worktree` (`commands/agent.rs`),
`test_wait_released_returns_once_the_last_lease_drops` (`agent/child_leases.rs`),
`a_spawn_dropped_mid_handshake_kills_the_child_at_once`,
`a_spawn_dropped_while_its_child_starts_stops_the_child` and
`an_unclaimed_child_dropped_during_runtime_shutdown_is_still_killed` (`agent/codex/tests.rs`).

## Amended 2026-12-25: a kill ends the messages that wait

`agent_send_turn` writes a message to the log before it queues it
([ADR-0018](0018-agent-turn-scheduler.md)), so a kill owes each message an ending. It waits for the sends under
way (`SendPermit`), then withdraws the worker's messages from the scheduler's queue and ends each, and only
then stops the session: the end of the running turn would let the next message start. A turn that was already
dispatched is ended by its session.

A send under way waits for the log, which can take as long as a disk's flush. An app close has 2.5 s, so a
close that waited for the log would spend its budget before it ended anything. The closing mark therefore ends
that wait too (`SendPermit::unless_closing`), after 250 ms in which a healthy log answers. The message is not
sent, and the event writer puts its ending right behind its row when the row lands
(`EventSink::emit_awaiting_seq_or`).

An app close can still run out of its 2.5 s, because the kill of a hung provider takes seconds on a busy host.
The log must not wait for that and must not lose the endings either, so the close then ends what is open itself:
first the messages that wait, because the end of a running turn would dispatch the next, then every question and
turn of each session that is not down (`AgentSession::end_in_log`), as "The App Closed Before This Turn Ended".
From there nothing the provider still does is in the log. The registry's fence therefore keeps the sessions that
are being stopped, not only their number.

Pinned by `test_a_kill_ends_each_waiting_request_once_before_the_worker_is_gone`,
`test_a_request_acknowledged_too_late_is_ended`,
`test_sends_that_race_a_stop_and_a_kill_are_ended_once_or_never_recorded` (`commands/agent.rs`),
`test_a_kill_waits_for_a_send_and_refuses_the_next` (`agent/registry.rs`),
`test_a_close_out_of_time_ends_every_message_itself`,
`test_a_close_that_meets_a_send_on_a_hanging_log_ends_every_message` and
`test_a_message_the_close_overtook_is_ended_and_never_sent` (`runtime.rs`).
