# ADR-0017: Codex is driven over the verified app-server protocol

- **Status:** Accepted (supersedes the 2026-08-15 authored protocol); binary resolution superseded by [ADR-0038](0038-agent-provider-trust-model.md)
- **Date:** 2026-09-23

## Context

`codex app-server` is a stateful, bidirectional JSON-RPC 2.0 protocol: the client sends requests with
ids, the server sends notifications for streaming and lifecycle, and the server can send the client its
own id-bearing request mid-turn that blocks until answered (an approval). It is the structural opposite
of Claude Code's one-way NDJSON, and `CodexAdapter` shipped (2026-08-15) with no change to either trait
method's signature, the check that the trait survives a different protocol family. The one addition was
a new field, `Capabilities::interactive_permissions`.

That first cut was written when Codex was not installed on the build machine, so its method names and
parameter shapes (`thread/sendMessage`, `approval/request`, `sandboxPolicy`, and others) were authored
by extrapolation from three method names in a plan. It could not drive a real server. One consequence
was a security defect: the sandbox went out under a key the server ignored, so a read-only thread ran
under the user's default sandbox. A review also found a wire-order dependency (settling a turn depended
on a response arriving before the terminal notification, which JSON-RPC does not guarantee) that
produced zero `agent_turn_settled` events for a turn that completed.

## Decision

Rewrite against the schema codex-cli 0.156.1 generates (`codex app-server generate-json-schema` and
`generate-ts`), with the handshake, thread-open, resume, interrupt and stdin-EOF behaviour checked
against a live 0.156.1 server (no model turns):

- `initialize {clientInfo, capabilities}` must be the connection's first request (anything else is
  answered `-32600 Not initialized`), followed by the `initialized` notification. Unused notifications
  are opted out of.
- `thread/start`, or `thread/resume` for `AgentSpawnSpec::resume`, carries the tier's
  `approvalPolicy`, the sandbox under the key **`sandbox`**, and `model` only when one was asked for
  (a Claude alias is never forwarded). Only the resume carries `cwd`: a `thread/start` that names a
  folder makes Codex trust it as a project ([ADR-0038](0038-agent-provider-trust-model.md)), and the
  server runs there anyway. The response reports the applied policy and the folder; anything more
  permissive than requested, or another folder, refuses the session. The thread id is the `SessionKey`.
- `turn/start {threadId, input}` is acknowledged with the turn, whose id is the `TurnId`. Items stream
  as `item/started`, deltas, `item/completed`; `turn/completed` carries the terminal status
  (`completed` settles ok; `failed` and `interrupted` settle error). A completion that overtakes its
  acknowledgement settles exactly once.
- Approvals arrive as the server's own requests (`item/commandExecution/requestApproval`,
  `item/fileChange/requestApproval`, `item/permissions/requestApproval`), are surfaced as pending
  `agent_permission_request`, and are answered by `respond_permission` as a real round trip. A request
  the server later withdraws (`serverRequest/resolved`) is dropped. One that names a turn of the session's
  own thread that has ended is answered `-32602` and leaves no row. Two that wait under one item id are both
  declined, each with a row that says why: a model service can give one id to two calls of a response, and
  the server then takes the answer to one question for the other. A question about a file change names only
  the item, so the adapter adds the `changes` of the call that runs under that id, from its `item/started`,
  and a client needs nothing but the question. When calls that differ run there, or may
  run, nobody can say which is meant, and the question is declined in the same way; when none runs (a
  sub-agent's question), it goes out without them. Every other server request is
  answered `-32601`; none is left unanswered, because the server blocks the turn.
- Cancel is `turn/interrupt` (graceful; the thread survives); `resume` is `thread/resume`.
  Capabilities say so. `native_cost` is `false`: usage is token counts, never a dollar figure.
- Shutdown closes stdin, which app-server treats as a request to exit; the child is killed only after a
  grace period. Bounds: handshake 30 s, turn acknowledgement 30 s, other requests 10 s, interrupt
  settle 10 s, graceful exit 1 s, probe 5 s per CLI call and 15 s for the server it asks for its version. Both shells give an app close 2.5 s, and
  the grace leaves room in that for the kill, the last output and the settle of a Codex that hangs (where
  the kill takes longer, on a busy host, the close itself settles the turn, see
  [ADR-0040](0040-kill-stops-the-session-first.md));
  0.181.0-alpha.18 exits within 0.62 s of its stdin closing (2026-12-25).
- On Windows the `codex.cmd` npm shim is resolved through `PATHEXT`.

## Consequences

- A server older than 0.154.0, or one whose version cannot be read, is refused after `initialize` and before
  `thread/start`: it does not know the configuration key that a worker's private home relies on
  ([ADR-0038](0038-agent-provider-trust-model.md)).
- The adapter is tied to a verified server release (`VERIFIED_CODEX_VERSION`, 0.181.0-alpha.18 since the
  amendment below); serde ignores fields it does not read, so a newer server that only adds fields stays
  compatible.
- A thread is persisted by Codex only once it ran a turn; resuming one that never did fails with the
  server's `no rollout found`.
- A turn whose `turn/start` is never acknowledged has no id to settle, so its `send_turn` fails instead
  of hanging. Codex works on while it is being stopped, so teardown keeps the turn open until the child
  is reaped and the reader has handled what it still wrote (at most 0.5 s more), then settles what Codex
  did not, and emits `agent_session_exited`: a command Codex ran during the stop is in the log, its own
  `turn/completed` counts, and no event of the session follows the exit. An approval request that
  comes meanwhile leaves no row, because nobody can answer it. Claude Code's teardown does the same
  ([ADR-0016](0016-claude-code-control-protocol.md)).
- `never` and `danger-full-access` stay unconstructible ([ADR-0015](0015-trust-tiers-closed-vocabulary.md)).
- The fixtures are scripts authored from the generated schema and played by an ESM fake app-server that
  enforces `Not initialized` and records the adapter's wire traffic.

See [Adapter Layer](../architecture.md#adapter-layer).

## Amendment (2026-12-25): verified against codex-cli 0.181.0-alpha.18 with checked-in schemas

`VERIFIED_CODEX_VERSION` is 0.181.0-alpha.18, the npm `alpha` build of 2026-12-24. Its handshake, thread
open, refused resume and interrupt, and exit at stdin EOF were run against a live server on 2026-12-25,
without a model turn. The output of
`codex app-server generate-json-schema` for 0.180.0 (the npm `latest` on 2026-12-25) and 0.181.0-alpha.18 is
checked in under
`crates/swarm-core/tests/fixtures/codex/schema/<version>/`. One test asserts that the verified version is
the newest snapshot; another walks every method and notification name the adapter sends or matches and
fails with the name missing from any checked-in schema, so a renamed method fails in CI instead of at
runtime. The schema generator is marked experimental, and its output layout may move between alphas.
