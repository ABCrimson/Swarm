//! Ending a child process and everything it started.
//!
//! A provider CLI rarely runs alone: an npm install of Codex is a
//! `codex.cmd` shim that std runs through `cmd.exe /c`, with `node` and
//! the native binary beneath it, and a Bash tool call leaves a shell
//! under any provider. Killing only the child Swarm holds leaves the rest
//! writing in the worktree. A timed-out `git` call (`git::cli`) and the
//! hooks and helpers it started are ended the same way.
//!
//! | Platform | Group a child into | Terminate request | Forced kill |
//! |----------|--------------------|-------------------|-------------|
//! | Unix     | its own process group ([`lead_own_group`]) | `SIGTERM` + `SIGCONT` to the group | `SIGKILL` to the group |
//! | Windows  | (the parent-pid tree) | none | `taskkill /T /F` |
//!
//! On Unix a signal reaches the group through `kill(-pgid, sig)`, called
//! as `rustix::process::kill_process_group`, so the outcome is an errno
//! rather than the exit status of a `kill(1)` whose argument grammar
//! differs between procps-ng, busybox, util-linux and BSD. std exposes only
//! `SIGKILL` for the child itself: `ChildExt::send_signal` and
//! `ChildExt::send_process_group_signal` (rust-lang/rust#141975) and
//! `ChildExt::kill_process_group` (rust-lang/rust#156537) are unstable in
//! the pinned nightly, and the workspace uses no `#![feature]`. It also
//! denies `unsafe_code`, so the safe `rustix` call is the route. On Windows
//! a Job Object would need the same `unsafe`, and `taskkill /T` without
//! `/F` posts `WM_CLOSE`, which a windowless console child never
//! receives, so there is no graceful tree request there: a caller's
//! graceful step is closing the child's stdin.
//!
//! [`kill`] and, on Unix, [`terminate`] first ask `try_wait` whether the child
//! runs. An unreaped child keeps its pid (and, on Unix, its group id)
//! reserved; once `try_wait` has reaped it, the number can belong to an
//! unrelated process, so nothing is signalled after that. A grandchild
//! that outlives a provider which exited on its own is therefore not
//! reached.
//!
//! The Unix signals are non-blocking syscalls; on Windows [`kill`] runs
//! `taskkill` and waits for it, so call it off the async runtime's worker
//! threads.

#[cfg(windows)]
use std::process::Stdio;
use std::process::{Child, Command};

#[cfg(unix)]
use rustix::{
    io::Errno,
    process::{Pid, Signal, kill_process_group},
};

/// Windows `CREATE_NO_WINDOW`: `taskkill` itself must not open a console
/// window from the windowless desktop app.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Makes the child `cmd` starts the leader of a new process group (Unix),
/// so [`terminate`] and [`kill`] reach everything it starts unless a
/// descendant moves itself to another group or session. A no-op on
/// Windows, where the tree is the parent-pid chain `taskkill /T` walks.
#[cfg_attr(
    windows,
    expect(
        clippy::needless_pass_by_ref_mut,
        reason = "the unix arm mutates the parameter"
    )
)]
pub(crate) fn lead_own_group(
    #[cfg_attr(
        windows,
        expect(
            unused_variables,
            reason = "on Windows `taskkill /T` walks the parent-pid tree, so the command needs no grouping"
        )
    )]
    cmd: &mut Command,
) {
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(cmd, 0);
}

/// Whether `child` is still running (unreaped). An error from `try_wait`
/// counts as running: the child has not been reaped, so its pid is still
/// its own.
fn running(child: &mut Child) -> bool {
    match child.try_wait() {
        Ok(Some(_)) => false,
        Ok(None) => true,
        Err(error) => {
            tracing::warn!(pid = child.id(), %error, "polling a child before signalling its tree failed");
            true
        }
    }
}

/// Asks the group `child` leads to terminate: `SIGTERM`, then `SIGCONT`
/// so a member stopped by job control (a `SIGTTIN` from reading the
/// terminal outside the foreground group) acts on it. Does nothing on
/// Windows (see the module doc) or once the child has exited.
#[cfg_attr(
    windows,
    expect(
        clippy::needless_pass_by_ref_mut,
        reason = "the unix arm mutates the parameter"
    )
)]
pub(crate) fn terminate(
    #[cfg_attr(
        windows,
        expect(
            unused_variables,
            reason = "Windows has no graceful tree request: `taskkill /T` without `/F` posts `WM_CLOSE`, which a windowless console child never receives"
        )
    )]
    child: &mut Child,
) {
    #[cfg(unix)]
    if running(child) {
        let pgid = child.id();
        signal_group(pgid, Signal::TERM);
        signal_group(pgid, Signal::CONT);
    }
}

/// Force-kills `child` and everything in its tree, unless the child has
/// already exited: `SIGKILL` to its group (Unix), `taskkill /T /F`
/// (Windows), then `Child::kill` on the child itself in case the group
/// signal could not be sent. Does not reap the child.
pub(crate) fn kill(child: &mut Child) {
    if !running(child) {
        return;
    }
    #[cfg(unix)]
    signal_group(child.id(), Signal::KILL);
    #[cfg(windows)]
    kill_tree(child.id());
    if let Err(error) = child.kill() {
        tracing::debug!(pid = child.id(), %error, "killing the child after its tree failed");
    }
}

/// The group id `pgid` names, or `None` when signalling it could reach
/// more than the child's own group. `kill(-pgid, sig)` with `pgid` 0 hits
/// the caller's own group, a `u32` that does not fit an `i32` wraps to a
/// negative id, and `pgid` 1 makes rustix signal every process the caller
/// may signal (`kill_process_group` docs), so only `2..=i32::MAX` is a
/// group Swarm started.
#[cfg(unix)]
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
#[cfg(unix)]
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

/// Force-terminates the process tree rooted at `pid` with
/// `taskkill /T /F`.
#[cfg(windows)]
fn kill_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let status = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if let Err(error) = status {
        tracing::warn!(pid, %error, "could not run taskkill for a process tree");
    }
}

#[cfg(test)]
mod tests {
    use std::process::{ExitStatus, Stdio};
    use std::sync::mpsc::{self, RecvTimeoutError};
    use std::time::Duration;

    use super::*;

    /// A child that sleeps until it is killed.
    fn sleeper() -> Command {
        let mut cmd = if cfg!(windows) {
            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep 600",
            ]);
            cmd
        } else {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", "sleep 600"]);
            cmd
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        lead_own_group(&mut cmd);
        cmd
    }

    /// Reaps `child` with its own blocking `wait` on a helper thread and
    /// hands it back with its status, or fails the test if it has not
    /// exited 30 s after the signal (the helper thread is then left
    /// blocked in `wait`).
    fn reap_within_deadline(mut child: Child) -> (Child, ExitStatus) {
        let pid = child.id();
        let (reaped_tx, reaped_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let status = child.wait();
            let _ = reaped_tx.send((child, status));
        });
        match reaped_rx.recv_timeout(Duration::from_secs(30)) {
            Ok((child, status)) => (child, status.expect("the child is reaped")),
            Err(RecvTimeoutError::Timeout) => panic!("the child (pid {pid}) outlived its signal"),
            Err(RecvTimeoutError::Disconnected) => panic!("the reaping thread died"),
        }
    }

    #[test]
    fn test_kill_ends_a_running_child() {
        let mut child = sleeper().spawn().expect("the sleeper spawns");
        kill(&mut child);
        assert!(!reap_within_deadline(child).1.success());
    }

    /// Once reaped, a child is left alone: a second kill (and a
    /// terminate) signal nothing and leave the status as it was.
    #[test]
    fn test_kill_and_terminate_after_the_child_was_reaped_are_no_ops() {
        let mut child = sleeper().spawn().expect("the sleeper spawns");
        kill(&mut child);
        let (mut child, status) = reap_within_deadline(child);
        kill(&mut child);
        terminate(&mut child);
        assert_eq!(child.try_wait().expect("try_wait"), Some(status));
    }

    /// A group id that is 0, 1 or beyond `i32` could signal the caller's
    /// group or every process, so it names no target and nothing is sent.
    #[cfg(unix)]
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
    #[cfg(unix)]
    #[test]
    fn test_signalling_a_gone_group_reports_esrch() {
        let gone = group_target(u32::try_from(i32::MAX).expect("positive")).expect("valid id");
        assert_eq!(kill_process_group(gone, Signal::TERM), Err(Errno::SRCH));
    }

    #[cfg(unix)]
    #[test]
    fn test_terminate_ends_a_child_by_sigterm() {
        use std::os::unix::process::ExitStatusExt;

        let mut child = sleeper().spawn().expect("the sleeper spawns");
        terminate(&mut child);
        assert_eq!(reap_within_deadline(child).1.signal(), Some(15));
    }
}
