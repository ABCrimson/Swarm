//! The Unix half of [`super`]: a tree is the process group that its child leads.

use std::io;
use std::os::unix::process::CommandExt as _;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus};

use rustix::{
    io::Errno,
    process::{Pid, Signal, WaitId, WaitIdOptions, kill_process_group, waitid},
};

/// A child that leads a process group, from `tree_kill::spawn`. Dropping it ends
/// nothing.
#[derive(Debug)]
pub struct TreeChild {
    child: Child,
    /// The child was reaped, so its number may be another process's.
    reaped: bool,
}

impl TreeChild {
    /// Starts `command` as the leader of a process group of its own.
    pub(super) fn start(mut command: Command) -> io::Result<Self> {
        command.process_group(0);
        Ok(Self {
            child: command.spawn()?,
            reaped: false,
        })
    }

    /// The child's process id.
    pub fn id(&self) -> u32 {
        self.child.id()
    }

    /// The child's piped standard input, the first time it is asked for.
    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    /// The child's piped standard output, the first time it is asked for.
    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    /// The child's piped standard error, the first time it is asked for.
    pub fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.child.stderr.take()
    }

    /// The child's status if it has exited, which reaps it. What it started may
    /// still run.
    ///
    /// # Errors
    ///
    /// As [`Child::try_wait`].
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let status = self.child.try_wait()?;
        self.reaped |= status.is_some();
        Ok(status)
    }

    /// Waits for the child and reaps it.
    ///
    /// # Errors
    ///
    /// As [`Child::wait`].
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        let status = self.child.wait()?;
        self.reaped = true;
        Ok(status)
    }

    /// Kills the child alone. It is left for the caller to reap.
    ///
    /// # Errors
    ///
    /// As [`Child::kill`].
    pub fn kill(&mut self) -> io::Result<()> {
        self.child.kill()
    }

    /// Whether the child has exited. It is not reaped, so the number of its
    /// group stays its own until [`Self::end_tree`] has signalled it.
    pub(crate) fn has_exited(&mut self) -> bool {
        let Some(leader) = group_target(self.id()).filter(|_| !self.reaped) else {
            return true;
        };
        let look = WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT;
        match waitid(WaitId::Pid(leader), look) {
            Ok(status) => status.is_some(),
            Err(Errno::CHILD) => {
                self.reaped = true;
                true
            }
            Err(error) => {
                tracing::warn!(pid = self.id(), %error, "polling a stopping child failed");
                false
            }
        }
    }

    /// Asks the group to terminate: `SIGTERM`, then `SIGCONT` so a member stopped
    /// by job control (a `SIGTTIN` from reading the terminal outside the
    /// foreground group) acts on it.
    pub(super) fn terminate_tree(&self) {
        self.signal(Signal::TERM);
        self.signal(Signal::CONT);
    }

    /// Kills the group, also when the child has exited but was not reaped.
    pub(crate) fn end_tree(&mut self) {
        // Finds out whether the number is still the child's.
        self.has_exited();
        self.signal(Signal::KILL);
    }

    fn signal(&self, signal: Signal) {
        if !self.reaped {
            signal_group(self.id(), signal);
        }
    }
}

/// The group id `pgid` names, or `None` when signalling it could reach
/// more than the child's own group. `kill(-pgid, sig)` with `pgid` 0 hits
/// the caller's own group, a `u32` that does not fit an `i32` wraps to a
/// negative id, and `pgid` 1 makes rustix signal every process the caller
/// may signal (`kill_process_group` docs), so only `2..=i32::MAX` is a
/// group Swarm started.
fn group_target(pgid: u32) -> Option<Pid> {
    i32::try_from(pgid)
        .ok()
        .filter(|raw| *raw > 1)
        .and_then(Pid::from_raw)
}

/// Sends `signal` to process group `pgid` with `kill(-pgid, signal)`.
///
/// `ESRCH` means the group is already gone, the ordinary race with a
/// child that exits on its own: a `debug!`. On Apple targets `EPERM` is too:
/// XNU's group path skips zombie members (the `pgrp_iterate` filter in
/// `killpg1`, `bsd/kern/kern_sig.c`) and `kill(2)` returns `EPERM` when no
/// signalable member is left, while Linux counts a zombie as existing and
/// succeeds (kill(2): "EPERM: The calling process does not have permission
/// to send the signal to any of the target processes"). Elsewhere `EPERM`
/// is a refusal. A failed `SIGCONT` after a terminate is a best-effort
/// wake-up and only a `debug!`; a `SIGTERM` or `SIGKILL` that did not land
/// leaves the tree running and is a `warn!`.
fn signal_group(pgid: u32, signal: Signal) {
    let Some(group) = group_target(pgid) else {
        tracing::warn!(
            pgid,
            signal = ?signal,
            "refusing to signal an unusable process group id"
        );
        return;
    };
    let Err(error) = kill_process_group(group, signal) else {
        return;
    };
    let benign = error == Errno::SRCH
        || (cfg!(target_vendor = "apple") && error == Errno::PERM)
        || signal == Signal::CONT;
    if benign {
        tracing::debug!(pgid, signal = ?signal, %error, "the process group was not signalled");
    } else {
        tracing::warn!(pgid, signal = ?signal, %error, "signalling the process group failed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A group id that is 0, 1 or beyond `i32` could signal the caller's
    /// group or every process, so it names no target and nothing is sent.
    #[test]
    fn test_group_target_refuses_ids_that_could_reach_other_groups() {
        let max = u32::try_from(i32::MAX).expect("positive");
        for pgid in [0, 1, max + 1, u32::MAX] {
            assert_eq!(group_target(pgid), None, "pgid {pgid}");
        }
        assert_eq!(group_target(2), Pid::from_raw(2));
        assert_eq!(group_target(max), Pid::from_raw(i32::MAX));
    }

    /// A group that does not exist reports `ESRCH`, the errno
    /// `signal_group` logs at debug level (the highest id is no live group).
    #[test]
    fn test_signalling_a_gone_group_reports_esrch() {
        let gone = group_target(u32::try_from(i32::MAX).expect("positive")).expect("valid id");
        assert_eq!(kill_process_group(gone, Signal::TERM), Err(Errno::SRCH));
    }
}
