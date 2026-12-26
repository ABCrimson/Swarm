//! How far one line on its way to a provider's stdin got.
//!
//! An answer to a question passes three hands: the command that gives it,
//! the stdin thread that writes it, and the reader, which may see the turn
//! end meanwhile. All three read one [`Delivery`], so the log and the reply
//! to the person cannot disagree on whether the answer was sent.

use std::sync::atomic::{AtomicU8, Ordering};

/// What the acknowledgement of a line voided before its write says.
pub(super) const WITHDRAWN: &str = "Withdrawn Before It Was Sent";

/// Waiting for the stdin thread.
const QUEUED: u8 = 0;
/// The stdin thread is writing it: the provider may have read it already.
const WRITING: u8 = 1;
/// The provider has it.
const WRITTEN: u8 = 2;
/// It does not count as sent.
const VOID: u8 = 3;

/// The state of one line. It only moves forward, from queued through
/// writing and written to void, so a word once given is taken back by
/// nothing but [`Self::void`].
#[derive(Debug, Default)]
pub(super) struct Delivery(AtomicU8);

impl Delivery {
    /// The stdin thread asks before the first byte. `false`: the line was
    /// voided in the queue and must not be written.
    pub(super) fn begin(&self) -> bool {
        self.step(QUEUED, WRITING).is_ok()
    }

    /// The stdin thread reports the write's outcome. A line credited or
    /// voided during the write stays as it is.
    pub(super) fn finish(&self, written: bool) {
        let _ = self.step(WRITING, if written { WRITTEN } else { VOID });
    }

    /// Moves `from` to `to`, or returns the state it found instead.
    fn step(&self, from: u8, to: u8) -> Result<u8, u8> {
        self.0
            .compare_exchange(from, to, Ordering::SeqCst, Ordering::SeqCst)
    }
}

/// The questions of the two that end a question.
#[cfg_attr(not(test), expect(dead_code, reason = "Task 5 is their first user"))]
impl Delivery {
    /// The provider has the line.
    pub(super) fn is_written(&self) -> bool {
        self.0.load(Ordering::SeqCst) == WRITTEN
    }

    /// The provider acted on the line, so a write under way counts as done
    /// before the stdin thread says so. `false` when the line is still
    /// queued or void: nobody can have acted on it.
    pub(super) fn credit(&self) -> bool {
        let _ = self.step(WRITING, WRITTEN);
        self.is_written()
    }

    /// Voids a queued line. `true` when the line will never be written,
    /// `false` when it is being written or has been.
    pub(super) fn void_unsent(&self) -> bool {
        self.step(QUEUED, VOID)
            .map_or_else(|state| state == VOID, |_| true)
    }

    /// Voids a line whose write has not ended, one under way included.
    /// `true` unless the line has been written.
    pub(super) fn void_unfinished(&self) -> bool {
        self.void_unsent()
            || self
                .step(WRITING, VOID)
                .map_or_else(|state| state == VOID, |_| true)
    }

    /// The line does not count, however far it got.
    pub(super) fn void(&self) {
        self.0.store(VOID, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_a_line_voided_in_the_queue_is_never_begun() {
        let line = Delivery::default();
        assert!(line.void_unsent());
        assert!(!line.begin(), "the writer must skip it");
        assert!(!line.is_written());
        assert!(!line.credit());
    }

    #[test]
    fn test_a_line_that_began_can_be_credited_but_not_called_unsent() {
        let line = Delivery::default();
        assert!(!line.credit(), "still queued: nobody can have acted on it");
        assert!(line.begin());
        assert!(!line.void_unsent());
        assert!(line.credit());
        // The writer's own word comes later and changes nothing.
        line.finish(false);
        assert!(line.is_written());
    }

    #[test]
    fn test_a_failed_write_and_a_closed_session_leave_it_unwritten() {
        let failed = Delivery::default();
        assert!(failed.begin());
        failed.finish(false);
        assert!(!failed.is_written());
        assert!(failed.void_unsent(), "it never will be written");

        let closed = Delivery::default();
        assert!(closed.begin());
        assert!(closed.void_unfinished());
        closed.finish(true);
        assert!(!closed.is_written(), "the first word stands");

        let sent = Delivery::default();
        assert!(sent.begin());
        sent.finish(true);
        assert!(!sent.void_unfinished());
        sent.void();
        assert!(!sent.is_written(), "the provider said it took no answer");
    }
}
