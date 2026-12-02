//! Per-worker counts of provider children not yet reaped.
//!
//! A provider adapter takes a [`ChildLease`] for a worker before it starts
//! that worker's CLI and drops it once the child has been reaped (or was
//! never started). A kill abandons an attach mid-handshake by dropping its
//! spawn future, and the child it started is then stopped in the
//! background; [`ChildLeases::wait_released`] is how the kill waits for
//! that child before it removes the worktree the child runs in. The lease
//! is taken inside the spawn future, before the blocking task that starts
//! the child is queued, so once that future has been dropped no child of
//! it can start without a lease already counted.

use std::sync::Arc;

use dashmap::DashMap;
use tokio::sync::watch;
use uuid::Uuid;

/// Each worker's count of unreaped children; an entry exists only while
/// the count is above zero.
type LiveChildren = Arc<DashMap<Uuid, watch::Sender<usize>>>;

/// One child's claim on its worker, from [`ChildLeases::lease`]: taken
/// before the child is started and dropped once it has been reaped.
#[must_use = "a child lease counts the child only while it is held"]
pub(crate) struct ChildLease {
    children: LiveChildren,
    worker_id: Uuid,
}

impl Drop for ChildLease {
    fn drop(&mut self) {
        if let Some(count) = self.children.get(&self.worker_id) {
            count.send_modify(|live| *live -= 1);
        }
        self.children
            .remove_if(&self.worker_id, |_, count| *count.borrow() == 0);
    }
}

/// The leases one adapter has out, shared by every clone.
#[derive(Debug, Clone, Default)]
pub(crate) struct ChildLeases {
    children: LiveChildren,
}

impl ChildLeases {
    /// Counts one more child of `worker_id` until the lease drops.
    pub(crate) fn lease(&self, worker_id: Uuid) -> ChildLease {
        self.children
            .entry(worker_id)
            .or_default()
            .send_modify(|live| *live += 1);
        ChildLease {
            children: Arc::clone(&self.children),
            worker_id,
        }
    }

    /// How many leases `worker_id` has out.
    #[cfg(test)]
    pub(crate) fn held(&self, worker_id: Uuid) -> usize {
        self.children
            .get(&worker_id)
            .map_or(0, |count| *count.borrow())
    }

    /// How many [`Self::wait_released`] calls are waiting on `worker_id`.
    #[cfg(test)]
    pub(crate) fn waiters(&self, worker_id: Uuid) -> usize {
        self.children
            .get(&worker_id)
            .map_or(0, |count| count.receiver_count())
    }

    /// Waits until every lease on `worker_id` has dropped, that is until
    /// every child started for it has been reaped. Cancel safe.
    pub(crate) async fn wait_released(&self, worker_id: Uuid) {
        let Some(mut live) = self.children.get(&worker_id).map(|count| count.subscribe()) else {
            return;
        };
        // A closed channel means the last lease removed the entry.
        let _released = live.wait_for(|live| *live == 0).await.is_ok();
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    /// The wait holds while any lease is out and ends with the last one.
    /// The waiter is parked on the count before the first lease drops, so
    /// a wait that returned early fails the `is_finished` check.
    #[tokio::test(start_paused = true)]
    async fn test_wait_released_returns_once_the_last_lease_drops() {
        let leases = ChildLeases::default();
        let worker = Uuid::new_v4();
        let other = Uuid::new_v4();
        let first = leases.lease(worker);
        let second = leases.lease(worker);
        let _unrelated = leases.lease(other);
        assert_eq!(leases.held(worker), 2);

        let waiting = tokio::spawn({
            let leases = leases.clone();
            async move { leases.wait_released(worker).await }
        });
        while leases.waiters(worker) == 0 && !waiting.is_finished() {
            tokio::task::yield_now().await;
        }
        drop(first);
        assert_eq!(leases.held(worker), 1, "one child still runs");
        tokio::task::yield_now().await;
        assert!(
            !waiting.is_finished(),
            "the wait holds while one child still runs"
        );
        drop(second);
        tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .expect("the wait ends with the last lease")
            .unwrap();
        assert_eq!(leases.held(worker), 0);
        assert_eq!(leases.held(other), 1, "another worker's lease is its own");
        // No lease at all: nothing to wait for.
        tokio::time::timeout(Duration::from_secs(5), leases.wait_released(worker))
            .await
            .unwrap();
    }
}
