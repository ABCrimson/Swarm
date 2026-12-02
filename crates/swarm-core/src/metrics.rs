//! Host and per-worker resource metrics.
//!
//! [`start_metrics_loop`] pushes a `system_metrics` event every
//! `METRICS_INTERVAL` (host CPU and RAM plus the worker count);
//! [`MetricsSnapshot::collect`] answers `get_metrics` on demand with the same host
//! figures, the worker count per state, and each worker's CPU and memory
//! summed over its whole process tree.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use sysinfo::{
    CpuRefreshKind, MemoryRefreshKind, Pid, ProcessRefreshKind, ProcessesToUpdate, RefreshKind,
    System,
};
use tokio::time::MissedTickBehavior;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::events::{EventSink, SwarmEvent, SystemMetricsPayload};
use crate::worker::registry::{AggregateMetrics, WorkerRegistry};

/// How often [`start_metrics_loop`] samples the host.
const METRICS_INTERVAL: Duration = Duration::from_millis(500);

const BYTES_PER_MIB: f64 = 1024.0 * 1024.0;

/// The `sysinfo` state shared by the metrics loop and [`MetricsSnapshot::collect`].
///
/// CPU usage is a delta between two refreshes of the same `System`, so
/// one instance lives for the whole run instead of a fresh one per
/// sample.
#[derive(Clone)]
pub struct SharedSystem(Arc<Mutex<System>>);

impl SharedSystem {
    /// Loads only what the host metrics read (global CPU usage and RAM);
    /// the process table is read on demand by [`MetricsSnapshot::collect`].
    ///
    /// # Errors
    ///
    /// The platform's system-information backend could not be initialised.
    pub fn new() -> Result<Self, sysinfo::Error> {
        let host = RefreshKind::nothing()
            .with_cpu(CpuRefreshKind::nothing().with_usage())
            .with_memory(MemoryRefreshKind::nothing().with_ram());
        System::new_with_specifics(host).map(|sys| Self(Arc::new(Mutex::new(sys))))
    }
}

/// Host-wide CPU and RAM usage.
#[derive(Debug, Clone, Copy)]
struct HostUsage {
    cpu_percent: f64,
    memory_mb: f64,
    memory_total_mb: f64,
}

impl HostUsage {
    /// Refreshes `sys`'s CPU and RAM figures and reads them. Blocking.
    fn refresh(sys: &mut System) -> Self {
        sys.refresh_cpu_usage();
        sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        Self {
            cpu_percent: f64::from(sys.global_cpu_usage()),
            memory_mb: sys.used_memory() as f64 / BYTES_PER_MIB,
            memory_total_mb: sys.total_memory() as f64 / BYTES_PER_MIB,
        }
    }
}

/// Starts the background loop that emits a `system_metrics` event every
/// `METRICS_INTERVAL` until `cancel` fires.
///
/// After a stall (a busy blocking pool, a suspended machine) the next
/// sample waits a full interval rather than catching up with
/// back-to-back refreshes, whose CPU deltas would be meaningless. A
/// sample whose refresh panics is logged and skipped, never reported as
/// zeros.
pub fn start_metrics_loop(
    sink: EventSink,
    registry: WorkerRegistry,
    shared_sys: SharedSystem,
    cancel: CancellationToken,
) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(METRICS_INTERVAL);
        interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        tracing::info!(
            interval_ms = METRICS_INTERVAL.as_millis(),
            "metrics loop started"
        );

        while cancel.run_until_cancelled(interval.tick()).await.is_some() {
            let sys = Arc::clone(&shared_sys.0);
            let host = match tokio::task::spawn_blocking(move || {
                HostUsage::refresh(&mut sys.lock())
            })
            .await
            {
                Ok(host) => host,
                Err(e) => {
                    tracing::error!(error = %e, "host metrics refresh failed; sample skipped");
                    continue;
                }
            };
            sink.emit(SwarmEvent::SystemMetrics(SystemMetricsPayload {
                cpu_percent: host.cpu_percent,
                memory_mb: host.memory_mb,
                memory_total_mb: host.memory_total_mb,
                worker_count: registry.count(),
                timestamp: crate::clock::unix_millis(),
            }));
        }
        tracing::info!("metrics loop shutting down");
    });
}

/// One worker's resource usage, summed over its shell and every process
/// descended from it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerProcessMetrics {
    /// The worker.
    pub worker_id: Uuid,
    /// OS process ID of the worker's shell, if the OS reported one.
    pub pid: Option<u32>,
    /// CPU usage of the process tree, in percent of one core (so it can
    /// exceed 100 on a multi-core machine).
    pub cpu_percent: f64,
    /// Resident memory of the process tree, in bytes.
    pub memory_bytes: u64,
}

/// The `get_metrics` result, built by [`Self::collect`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricsSnapshot {
    /// Host CPU usage across all cores, in percent.
    pub cpu_percent: f64,
    /// Host RAM in use, in MiB.
    pub memory_mb: f64,
    /// Host RAM installed, in MiB.
    pub memory_total_mb: f64,
    /// Registered workers per state (flattened: `totalWorkers`,
    /// `running`, `paused`, `idle`, `errored`).
    #[serde(flatten)]
    pub workers: AggregateMetrics,
    /// Each worker's process-tree usage.
    pub per_worker: Vec<WorkerProcessMetrics>,
}

impl MetricsSnapshot {
    /// Refreshes the host figures and the process table, then measures
    /// every registered worker. Blocking.
    ///
    /// Per-process CPU usage is a delta since the previous refresh of
    /// the same [`SharedSystem`], so the first snapshot reports 0 for
    /// every worker.
    pub fn collect(registry: &WorkerRegistry, shared_sys: &SharedSystem) -> Self {
        let mut sys = shared_sys.0.lock();
        let host = HostUsage::refresh(&mut sys);
        // Every process, not only the workers' shells: their
        // descendants are only found through the parent links of the
        // whole table. CPU and memory only, no command lines, and no
        // tasks: the table then holds processes only, and Linux skips the
        // `/proc/<pid>/task` walk per process.
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing()
                .with_cpu()
                .with_memory()
                .without_tasks(),
        );
        let per_worker = collect_per_worker_metrics(registry, &sys);
        drop(sys);

        Self {
            cpu_percent: host.cpu_percent,
            memory_mb: host.memory_mb,
            memory_total_mb: host.memory_total_mb,
            workers: registry.aggregate_metrics(),
            per_worker,
        }
    }
}

/// Measures every registered worker's process tree in `sys`, whose
/// process table the caller has already refreshed. A worker without a
/// PID, or whose shell has exited, reports zeros.
fn collect_per_worker_metrics(
    registry: &WorkerRegistry,
    sys: &System,
) -> Vec<WorkerProcessMetrics> {
    let tree = ProcessTree::new(sys);
    registry
        .list_workers()
        .into_iter()
        .map(|worker| {
            let (cpu_percent, memory_bytes) = worker
                .pid
                .map_or((0.0, 0), |pid| tree.usage(Pid::from_u32(pid)));
            WorkerProcessMetrics {
                worker_id: worker.id,
                pid: worker.pid,
                cpu_percent,
                memory_bytes,
            }
        })
        .collect()
}

/// The parent-to-children links of a process table.
struct ProcessTree<'s> {
    sys: &'s System,
    children: HashMap<Pid, Vec<Pid>>,
}

impl<'s> ProcessTree<'s> {
    fn new(sys: &'s System) -> Self {
        let mut children = HashMap::<Pid, Vec<Pid>>::new();
        for (&pid, process) in sys.processes() {
            if let Some(parent) = process.parent() {
                children.entry(parent).or_default().push(pid);
            }
        }
        Self { sys, children }
    }

    /// CPU percent and memory bytes of `root` and all its descendants;
    /// zeros when `root` is not running.
    fn usage(&self, root: Pid) -> (f64, u64) {
        let (mut cpu, mut memory) = (0.0, 0);
        if self.sys.process(root).is_none() {
            return (cpu, memory);
        }
        let mut seen = HashSet::new();
        let mut pending = vec![root];
        while let Some(pid) = pending.pop() {
            // A reused PID could close a loop in the parent links.
            if !seen.insert(pid) {
                continue;
            }
            if let Some(process) = self.sys.process(pid) {
                cpu += f64::from(process.cpu_usage());
                memory += process.memory();
            }
            pending.extend(self.children.get(&pid).into_iter().flatten());
        }
        (cpu, memory)
    }
}

#[cfg(test)]
mod tests {
    use std::process::{Child, Command, Stdio};
    use std::time::Instant;

    use super::*;
    use crate::worker::handle::{WorkerHandle, WorkerState};

    #[test]
    fn test_shared_system_loads_host_memory_but_no_process_table() {
        let shared = SharedSystem::new().unwrap();
        let sys = shared.0.lock();
        assert!(sys.total_memory() > 0);
        assert!(
            sys.processes().is_empty(),
            "the process table loads on demand"
        );
    }

    #[test]
    fn test_collect_per_worker_metrics_empty_registry() {
        let registry = WorkerRegistry::new();
        let sys = System::new().unwrap();
        assert_eq!(collect_per_worker_metrics(&registry, &sys), []);
    }

    #[test]
    fn test_snapshot_shape_on_empty_registry() {
        let registry = WorkerRegistry::new();
        let snap = serde_json::to_value(MetricsSnapshot::collect(
            &registry,
            &SharedSystem::new().unwrap(),
        ))
        .unwrap();
        assert_eq!(snap["totalWorkers"], 0);
        assert_eq!(snap["running"], 0);
        assert!(snap["memoryTotalMb"].as_f64().unwrap() > 0.0);
        assert_eq!(snap["perWorker"], serde_json::json!([]));
    }

    /// A shell that runs one long-lived child and waits for it.
    fn spawn_parent_with_child() -> Child {
        let mut cmd = if cfg!(windows) {
            let mut cmd = Command::new("cmd.exe");
            cmd.args(["/d", "/c", "ping -n 60 127.0.0.1 >nul"]);
            cmd
        } else {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "sleep 60 & wait"]);
            cmd
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("the test shell spawns")
    }

    /// A worker's usage is summed over its shell and every descendant
    /// process, so the programs it runs (builds, agents) are counted.
    #[test]
    fn test_worker_usage_includes_the_shells_descendants() {
        let parent = std::mem::DropGuard::new(spawn_parent_with_child(), |mut parent: Child| {
            let _ = parent.kill();
            let _ = parent.wait();
        });
        let parent_pid = Pid::from_u32(parent.id());

        let registry = WorkerRegistry::new();
        let worker_id = registry
            .register(WorkerHandle {
                id: Uuid::new_v4(),
                state: WorkerState::Running,
                name: "tree".to_owned(),
                pid: Some(parent_pid.as_u32()),
                started_at: 0,
                pty_writer: None,
                child: None,
                worktree_path: None,
                repo_root: None,
                branch: None,
                base_commit: None,
                last_shipped_seq: None,
                last_shipped_commit: None,
            })
            .unwrap();

        let mut sys = System::new().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let child_pid = loop {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing().with_memory().without_tasks(),
            );
            let child = sys
                .processes()
                .iter()
                .find(|(_, process)| process.parent() == Some(parent_pid))
                .map(|(&pid, _)| pid);
            if let Some(child) = child {
                break child;
            }
            assert!(
                Instant::now() < deadline,
                "the shell never started its child"
            );
            std::thread::sleep(Duration::from_millis(20));
        };

        let own = sys.process(parent_pid).unwrap().memory();
        let child = sys.process(child_pid).unwrap().memory();
        let metrics = collect_per_worker_metrics(&registry, &sys);
        assert_eq!(metrics.len(), 1);
        assert_eq!(metrics[0].worker_id, worker_id);
        assert!(child > 0, "the child has resident memory");
        assert!(
            metrics[0].memory_bytes >= own + child,
            "{} < shell {own} + child {child}",
            metrics[0].memory_bytes
        );
    }

    /// A worker without a PID, or whose PID is not in the process table
    /// (its shell has exited), reports zeros and keeps its PID.
    #[test]
    fn test_a_worker_without_a_live_shell_reports_zeros() {
        for pid in [None, Some(u32::MAX - 1)] {
            let registry = WorkerRegistry::new();
            registry
                .register(WorkerHandle {
                    id: Uuid::new_v4(),
                    state: WorkerState::Error,
                    name: "gone".to_owned(),
                    pid,
                    started_at: 0,
                    pty_writer: None,
                    child: None,
                    worktree_path: None,
                    repo_root: None,
                    branch: None,
                    base_commit: None,
                    last_shipped_seq: None,
                    last_shipped_commit: None,
                })
                .unwrap();
            let metrics = collect_per_worker_metrics(&registry, &System::new().unwrap());
            assert_eq!(metrics.len(), 1);
            assert_eq!(metrics[0].pid, pid);
            assert_eq!(
                (metrics[0].cpu_percent, metrics[0].memory_bytes),
                (0.0, 0),
                "{pid:?}"
            );
        }
    }

    /// A worker running as this process.
    fn registry_with_self(name: &str) -> WorkerRegistry {
        let registry = WorkerRegistry::new();
        registry
            .register(WorkerHandle {
                id: Uuid::new_v4(),
                state: WorkerState::Running,
                name: name.to_owned(),
                pid: Some(std::process::id()),
                started_at: 0,
                pty_writer: None,
                child: None,
                worktree_path: None,
                repo_root: None,
                branch: None,
                base_commit: None,
                last_shipped_seq: None,
                last_shipped_commit: None,
            })
            .unwrap();
        registry
    }

    /// `collect` refreshes the process table and counts workers per state.
    #[test]
    fn test_snapshot_measures_a_registered_worker() {
        let registry = registry_with_self("self");
        let snap = MetricsSnapshot::collect(&registry, &SharedSystem::new().unwrap());
        assert_eq!(snap.workers.total_workers, 1);
        assert_eq!(snap.workers.running, 1);
        assert_eq!(snap.per_worker.len(), 1);
        assert_eq!(snap.per_worker[0].pid, Some(std::process::id()));
        assert!(
            snap.per_worker[0].memory_bytes > 0,
            "the test process has resident memory"
        );
    }

    /// CPU is summed into the tree too.
    #[test]
    fn test_worker_usage_includes_cpu() {
        let registry = registry_with_self("busy");
        let refresh = |sys: &mut System| {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing().with_cpu().without_tasks(),
            );
        };
        // Spinning before the first refresh too gives this process a
        // nonzero CPU time to diff against (sysinfo skips a process whose
        // previous sample read zero).
        let busy = || {
            let until = Instant::now() + sysinfo::MINIMUM_CPU_UPDATE_INTERVAL * 2;
            let mut spins = 0_u64;
            while Instant::now() < until {
                spins = std::hint::black_box(spins.wrapping_add(1));
            }
        };
        let mut sys = System::new().unwrap();
        busy();
        refresh(&mut sys);
        busy();
        refresh(&mut sys);
        let metrics = collect_per_worker_metrics(&registry, &sys);
        assert_eq!(metrics.len(), 1);
        assert!(
            metrics[0].cpu_percent > 0.0,
            "got {}",
            metrics[0].cpu_percent
        );
    }

    /// The loop emits `system_metrics` ticks and stops when cancelled; the
    /// clock is paused, so the interval is stepped, never waited for.
    #[tokio::test(start_paused = true)]
    async fn test_metrics_loop_emits_system_metrics_until_cancelled() {
        use crate::orchestration::{DomainEvent, EventLog, OrchestrationEngine};

        let (tx, rx) = std::sync::mpsc::channel::<DomainEvent>();
        let engine =
            OrchestrationEngine::start(EventLog::open_in_memory().unwrap(), None, move |e| {
                let _ = tx.send(e.clone());
            });
        let cancel = CancellationToken::new();
        let shared = SharedSystem::new().unwrap();
        start_metrics_loop(
            engine.sink(),
            WorkerRegistry::new(),
            shared.clone(),
            cancel.clone(),
        );
        let ticks = || {
            rx.try_iter()
                .filter_map(|e| match e.event {
                    SwarmEvent::SystemMetrics(payload) => Some(payload),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        // The first tick is immediate; the host refresh runs on the
        // blocking pool, which holds the paused clock back while it works.
        let first_deadline = Instant::now() + Duration::from_secs(10);
        let mut first = None;
        while Instant::now() < first_deadline {
            engine.flush().await.unwrap();
            if let Some(payload) = ticks().into_iter().next() {
                first = Some(payload);
                break;
            }
            tokio::time::advance(METRICS_INTERVAL).await;
        }
        let first = first.expect("no system_metrics tick");
        assert!(first.memory_total_mb > 0.0);
        assert_eq!(first.worker_count, 0);

        // A sample already on the blocking pool when the token fires still
        // lands, so wait for the loop to end: it holds the only other
        // handle to `shared`.
        cancel.cancel();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Arc::strong_count(&shared.0) > 1 {
            assert!(
                Instant::now() < deadline,
                "the loop never stopped after cancel"
            );
            tokio::task::yield_now().await;
        }
        engine.flush().await.unwrap();
        let _ = ticks();
        tokio::time::advance(METRICS_INTERVAL * 5).await;
        engine.flush().await.unwrap();
        assert!(ticks().is_empty(), "the loop kept emitting after cancel");
    }
}
