//! Test-only construction helpers for every `commands::*` test module.

use std::mem::DropGuard;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};

use super::{Ctx, CtxInner};
use crate::Paths;
use crate::agent::scheduler::execute_turn;
use crate::agent::{
    AgentScheduler, AgentSchedulerConfig, AgentSessionRegistry, ClaudeCodeAdapter, CodexAdapter,
};
use crate::bus::channel::MessageBus;
use crate::bus::router::Router;
use crate::events::EventSink;
use crate::git::RepoLocks;
use crate::metrics::SharedSystem;
use crate::orchestration::{DomainEvent, EventLog, OrchestrationEngine};
use crate::runtime::StartupNotices;
use crate::session::SessionManager;
use crate::worker::registry::WorkerRegistry;

/// A fully wired `Ctx` over an in-memory event log and a fresh temp
/// data directory (removed when the returned guard drops), plus a
/// receiver of every envelope the engine emits. No single-instance
/// lock is taken, so any number can coexist.
pub(crate) fn test_ctx() -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    test_ctx_with_claude(ClaudeCodeAdapter::new)
}

/// [`test_ctx`] whose Claude Code adapter is built by `claude_adapter`
/// from the engine's sink, e.g. a [`ClaudeCodeAdapter::with_test_binary`]
/// stand-in for the CLI.
pub(crate) fn test_ctx_with_claude(
    claude_adapter: impl FnOnce(EventSink) -> ClaudeCodeAdapter,
) -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    test_ctx_with_adapters(claude_adapter, |codex| codex)
}

/// [`test_ctx`] whose Codex adapter drives `node prefix_args...` (a fake
/// app-server) through [`CodexAdapter::driving_fake_for_test`], with the
/// production timeouts and each worker's private home under the temp data
/// directory.
pub(crate) fn test_ctx_with_codex(
    prefix_args: Vec<String>,
) -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    test_ctx_with_adapters(ClaudeCodeAdapter::new, |codex| {
        codex.driving_fake_for_test(prefix_args)
    })
}

/// The shared body of the constructors above: `codex_adapter` gets the
/// runtime-shaped Codex adapter and returns the one the `Ctx` holds.
fn test_ctx_with_adapters(
    claude_adapter: impl FnOnce(EventSink) -> ClaudeCodeAdapter,
    codex_adapter: impl FnOnce(CodexAdapter) -> CodexAdapter,
) -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    let (dir, cleanup) = crate::test_support::temp_dir("cmd-test");

    let (events_tx, events) = mpsc::channel();
    let engine = OrchestrationEngine::start(EventLog::open_in_memory().unwrap(), None, move |e| {
        let _ = events_tx.send(e.clone());
    });
    let sink = engine.sink();
    let message_bus = MessageBus::new();
    // Built like the runtime's: each Codex worker's home sits under `dir`.
    let codex_adapter = codex_adapter(CodexAdapter::new(sink.clone()).with_data_dir(&dir));
    let agent_session_registry = AgentSessionRegistry::new();
    // As in the runtime, a queued turn runs on its worker's live session.
    let scheduler = AgentScheduler::new(AgentSchedulerConfig::default(), {
        let (sessions, sink) = (agent_session_registry.clone(), sink.clone());
        move |request| execute_turn(sessions.clone(), sink.clone(), request)
    });
    let ctx = CtxInner {
        paths: Paths { data_dir: dir },
        registry: WorkerRegistry::new(),
        session_manager: SessionManager::new(),
        repo_locks: RepoLocks::new(),
        router: Router::new(message_bus.clone(), sink.clone()),
        message_bus,
        shared_system: SharedSystem::new().unwrap(),
        claude_adapter: Arc::new(claude_adapter(sink.clone())),
        codex_adapter: Arc::new(codex_adapter),
        agent_session_registry,
        scheduler: Arc::new(scheduler),
        startup_notices: StartupNotices::default(),
        engine,
        sink,
    }
    .into();
    (ctx, cleanup, events)
}
