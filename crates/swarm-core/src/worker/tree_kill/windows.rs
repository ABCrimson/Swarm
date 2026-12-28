//! The Windows half of [`super`]: a tree is the job object that its child is in.

use std::io;
use std::process::{ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus};

use process_wrap::std::{ChildWrapper, CommandWrap, CreationFlags, JobObject};

/// `CREATE_NO_WINDOW`: a console program that the windowless desktop app starts
/// (`claude`, `codex`, `node`, `git`) opens no window of its own.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A child in a job object of its own, from `tree_kill::spawn`. Dropping it ends
/// nothing: the job has no limit, and lives on with the processes in it.
#[derive(Debug)]
pub struct TreeChild {
    /// The job around the child. Its `start_kill` ends the whole tree; what it
    /// wraps speaks for the child alone.
    tree: Box<dyn ChildWrapper>,
}

impl TreeChild {
    /// Starts `command` in a job of its own. Windows makes the process
    /// suspended, and it runs its first instruction once it is in the job, so
    /// nothing that it starts is outside.
    pub(super) fn start(command: Command) -> io::Result<Self> {
        let tree = CommandWrap::from(command)
            .wrap(CreationFlags(CREATE_NO_WINDOW))
            .wrap(JobObject)
            .spawn()?;
        Ok(Self { tree })
    }

    /// The child's process id.
    pub fn id(&self) -> u32 {
        self.tree.id()
    }

    /// The child's piped standard input, the first time it is asked for.
    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.tree.stdin().take()
    }

    /// The child's piped standard output, the first time it is asked for.
    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.tree.stdout().take()
    }

    /// The child's piped standard error, the first time it is asked for.
    pub fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.tree.stderr().take()
    }

    /// The child's status if it has exited. What it started may still run.
    ///
    /// # Errors
    ///
    /// As [`std::process::Child::try_wait`].
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.tree.inner_mut().try_wait()
    }

    /// Waits for the child alone.
    ///
    /// # Errors
    ///
    /// As [`std::process::Child::wait`].
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        self.tree.inner_mut().wait()
    }

    /// Kills the child alone. It is left for the caller to wait for.
    ///
    /// # Errors
    ///
    /// As [`std::process::Child::kill`].
    pub fn kill(&mut self) -> io::Result<()> {
        self.tree.inner_mut().start_kill()
    }

    /// Whether the child has exited.
    pub(crate) fn has_exited(&mut self) -> bool {
        !super::is_running(self)
    }

    /// Terminates the job, also when the child has exited.
    pub(crate) fn end_tree(&mut self) {
        if let Err(error) = self.tree.start_kill() {
            tracing::warn!(pid = self.id(), %error, "terminating the job of a child failed");
        }
    }
}
