# ADR-0010: Ship errors are typed objects

- **Status:** Accepted
- **Date:** 2026-08-14

## Context

The rest of the IPC surface rejects with a human-readable string (`AppError` serialises to its
`Display` text). The ship UI needs to branch: a rejected push should offer fetch-and-rebase, an
expired credential should offer re-authentication, `nothingToCommit` should just be reported. A
string carries the message but not a machine-checkable kind to switch on.

## Decision

The four ship commands (`git_ship_preflight`, `git_stage_commit`, `git_push`, `ship_compare_url`)
reject with `ShipError { kind, message, remedy, output }`, serialised as an object. `ShipErrorKind` is a
closed list (`workerNotFound`, `noWorktree`, `primaryCheckout`, `invalidBranch`, `noRemote`,
`nonGitHubHost`, `nothingToCommit`, `identityMissing`, `hookFailed`, `pushRejected`, `changed`,
`authExpired`, `timeout`, `unknown`); `ShipRemedy` is `fetchAndRebase`, `reAuthenticate` or `configureIdentity`.
`message` is a Title Case lead saying what happened and, when no remedy follows, what to do, in
one sentence (two in `ship_compare_url`'s leads for an unreadable or non-GitHub `origin`, whose
second says the push is unaffected), and never carries git's text; `output` carries git's or a
hook's own text (redacted), the failed call's own error text, or the paths a refusal names, and is
an explicit `null` when there is none (a row persisted without the key reads as `null`).
A lower-level `AppError` bridges in through `From<AppError> for ShipError`, which
classifies an `AppError::GitTimeout` as `timeout` and every other variant as `unknown` with the error's
own text as `output`, so the divergence stays inside the ship module.

`validate_repo_root` and the read-only `ship_context` report their failures (an unreadable event log,
say) as ordinary strings; only a malformed worker id in `ship_context` is a `ShipError`. The frontend wraps
the object in `ShipCommandError`, a real `Error` subclass carrying `.shipError`, and normalises the
plain-string case (bad arguments, a panicked task) to `kind: "unknown"`, with its own lead and the
string as `output`. A `kind` the client does not know (a newer daemon over `swarmd --serve-ui`) parses
as `unknown`, and a `remedy` it does not know as `null`, so the failure still shows the daemon's lead
and output. The `remedy` key must still be there, a string or `null`: an `Error` (a transport timeout,
a lost connection) has its own `message` but no `remedy`, and stays itself so the ship flow can
reconcile it by class.

## Consequences

- Two error conventions exist on the IPC surface, a documented, deliberate divergence.
- Over `swarmd`, the registry returns the same JSON, so remote clients get the same objects.
- Adding a kind means updating the Rust enum, the TypeScript schema and the UI's remedy mapping.

See [Errors](../architecture.md#errors) and [api.md](../api.md).
