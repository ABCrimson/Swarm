//! Ending a child process and everything it started.
//!
//! A provider CLI rarely runs alone: an npm install of Codex is a
//! `codex.cmd` shim that std runs through `cmd.exe /c`, with `node` and
//! the native binary beneath it, and a Bash tool call leaves a shell
//! under any provider. Killing only the child Swarm holds leaves the rest
//! writing in the worktree. A timed-out `git` call (`git::cli`) and the
//! hooks and helpers it started are ended the same way.
//!
//! So [`spawn`] gives every child with pipes a tree of its own:
//!
//! | Platform | The tree | Terminate request | Forced kill |
//! |----------|----------|-------------------|-------------|
//! | Unix     | the process group that the child leads | `SIGTERM` + `SIGCONT` to the group | `SIGKILL` to the group |
//! | Windows  | the job object that the child is in | none | `TerminateJobObject` |
//!
//! On Unix a signal reaches the group through `kill(-pgid, sig)`, called
//! as `rustix::process::kill_process_group`, so the outcome is an errno
//! rather than the exit status of a `kill(1)` whose argument grammar
//! differs between procps-ng, busybox, util-linux and BSD. std exposes only
//! `SIGKILL` for the child itself: `ChildExt::send_signal` and
//! `ChildExt::send_process_group_signal` (rust-lang/rust#141975) and
//! `ChildExt::kill_process_group` (rust-lang/rust#156537) are unstable in
//! the pinned nightly, and the safe `rustix` call does the same without one.
//!
//! On Windows the numbers of parents do not hold a tree together: Git Bash
//! puts a short-lived process between a shell and each program that it
//! starts, and `taskkill /T` stops where a parent has gone. A job holds
//! whatever was started in it, and Windows puts the child in as it makes the
//! process: the job is an attribute of the start, which std passes on under one
//! unstable feature (ADR-0014). A child that is started suspended, put in the job
//! and then resumed would be left suspended for ever, with all that it inherited,
//! if Swarm's process ended in between. A job inside a job is ordinary, so it does
//! not matter that Swarm runs in one (a CI runner's, a terminal's) or that a CLI
//! makes its own.
//! There is no graceful request to a tree of windowless console programs, so a
//! caller's graceful step is closing the child's stdin.
//!
//! What a tree reaches differs in one place. A Unix program that takes a session
//! of its own (`setsid`, as git's fsmonitor daemon and its detached maintenance
//! do) has left the group and outlives a kill. On Windows nothing that is started
//! in the job leaves it, a detached program included, so a kill ends that too. A
//! program that asks for a start outside the job (`CREATE_BREAKAWAY_FROM_JOB`) is
//! refused by Windows, access denied, and may not start at all. What another
//! service starts on request, as WMI does, was never in the job and runs on.
//!
//! **A child that exits by itself takes nothing along**, on any platform, and
//! neither does the end of Swarm's process: the job has no limit that would kill
//! when its last handle closes. A git that ran `commit` leaves its fsmonitor
//! daemon, its credential cache and what a hook put behind running, as in a
//! terminal. Whoever wants those ended too says so: [`TreeChild`]'s `end_tree`,
//! which `worker::proc::stop_tree_and_leftovers` calls, reaches them after the
//! child has exited.
//!
//! [`kill`] and [`terminate`] first ask `try_wait` whether the child
//! runs. An unreaped child keeps its pid (and, on Unix, its group id)
//! reserved; once `try_wait` has reaped it, the number can belong to an
//! unrelated process, so nothing is signalled then.
//!
//! Neither waits for what it ends: the signals and the end of a job are
//! system calls that return at once.

use std::io;
use std::process::Command;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use unix::TreeChild;
#[cfg(windows)]
pub use windows::TreeChild;

/// Starts `command` with a tree of its own, which [`terminate`] and [`kill`]
/// reach. On Windows it gets no console window; creation flags set on `command`
/// are replaced.
///
/// # Errors
///
/// As [`Command::spawn`]. On Windows also if the job for the child could not be
/// made; nothing was started then.
pub(crate) fn spawn(command: Command) -> io::Result<TreeChild> {
    TreeChild::start(command)
}

/// Whether `child` is still running (unreaped). An error from `try_wait`
/// counts as running: the child has not been reaped, so its pid is still
/// its own.
fn is_running(child: &mut TreeChild) -> bool {
    match child.try_wait() {
        Ok(status) => status.is_none(),
        Err(error) => {
            tracing::warn!(pid = child.id(), %error, "polling a child before signalling its tree failed");
            true
        }
    }
}

/// Asks the tree of `child` to terminate. Does nothing on Windows (see the
/// module doc) or once the child has exited.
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
            reason = "Windows has no graceful request to a tree of windowless console programs"
        )
    )]
    child: &mut TreeChild,
) {
    #[cfg(unix)]
    if is_running(child) {
        child.terminate_tree();
    }
}

/// Force-kills `child` and everything in its tree, unless the child has
/// already exited, then the child itself in case the tree could not be
/// ended. Does not reap the child.
pub(crate) fn kill(child: &mut TreeChild) {
    if !is_running(child) {
        return;
    }
    child.end_tree();
    if let Err(error) = child.kill() {
        tracing::debug!(pid = child.id(), %error, "killing the child after its tree failed");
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
        cmd
    }

    /// Reaps `child` with its own blocking `wait` on a helper thread and
    /// hands it back with its status, or fails the test if it has not
    /// exited 30 s after the signal (the helper thread is then left
    /// blocked in `wait`).
    fn reap_within_deadline(mut child: TreeChild) -> (TreeChild, ExitStatus) {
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
        let mut child = spawn(sleeper()).expect("the sleeper spawns");
        kill(&mut child);
        assert!(!reap_within_deadline(child).1.success());
    }

    /// Once reaped, a child is left alone: a second kill (and a
    /// terminate) signal nothing and leave the status as it was.
    #[test]
    fn test_kill_and_terminate_after_the_child_was_reaped_are_no_ops() {
        let mut child = spawn(sleeper()).expect("the sleeper spawns");
        kill(&mut child);
        let (mut child, status) = reap_within_deadline(child);
        kill(&mut child);
        terminate(&mut child);
        assert_eq!(child.try_wait().expect("try_wait"), Some(status));
    }

    /// Starts git with a command: see `git_args_of_a_sleeper`.
    fn git_with_a_command(
        dir: &std::path::Path,
        tail: &str,
    ) -> (TreeChild, crate::test_support::Met) {
        let pidfile = dir.join("pid");
        let mut command = Command::new("git");
        command
            .args(crate::test_support::git_args_of_a_sleeper(&pidfile, tail))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let git = spawn(command).expect("git spawns");
        (git, crate::test_support::pid_in(&pidfile))
    }

    /// Git Bash puts a process between a shell and what it starts, which is gone
    /// at once, so on Windows no number of a parent leads to the command here.
    #[test]
    fn test_kill_ends_what_a_shell_under_the_child_started() {
        let (dir, _guard) = crate::test_support::temp_dir("tree");
        let (mut git, command) = git_with_a_command(&dir, "; :");
        kill(&mut git);
        assert!(!git.wait().expect("git is reaped").success());
        crate::test_support::assert_gone_blocking(command, "the command");
    }

    /// Git's own daemons and what a hook detached go on when git is done.
    #[test]
    fn test_what_a_child_leaves_lives_on_when_it_exits_by_itself() {
        let (dir, _guard) = crate::test_support::temp_dir("tree");
        let (mut git, command) = git_with_a_command(&dir, " & :");
        let status = git.wait().expect("git is reaped");
        kill(&mut git);
        drop(git);
        let runs_on = command.is_running();
        crate::test_support::end(command);
        assert!(status.success(), "git ends by itself: {status}");
        assert!(runs_on, "the command ended with git");
    }

    #[cfg(unix)]
    #[test]
    fn test_terminate_ends_a_child_by_sigterm() {
        use std::os::unix::process::ExitStatusExt;

        let mut child = spawn(sleeper()).expect("the sleeper spawns");
        terminate(&mut child);
        assert_eq!(reap_within_deadline(child).1.signal(), Some(15));
    }
}
