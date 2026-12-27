//! The Windows half of [`super`]: a tree is the job object that its child is in.

use std::io;
use std::process::{ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus};
use std::time::{Duration, Instant};

use process_wrap::std::{ChildWrapper, CommandWrap, CreationFlags, JobObject};

/// `CREATE_NO_WINDOW`: a console program that the windowless desktop app starts
/// (`claude`, `codex`, `node`, `git`) opens no window of its own.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// How long [`TreeChild::wait`] waits for a killed tree to be gone. It takes a few
/// milliseconds; only a process that hangs in a driver takes this long.
const TREE_GONE_LIMIT: Duration = Duration::from_secs(2);

/// How often it looks.
const TREE_GONE_POLL: Duration = Duration::from_millis(5);

/// A child in a job object of its own, from `tree_kill::spawn`. Dropping it ends
/// nothing: the job has no limit, and lives on with the processes in it.
#[derive(Debug)]
pub struct TreeChild {
    /// The job around the child. It speaks for the whole tree (its `try_wait`
    /// says whether anything in the job runs, its `start_kill` ends all of it),
    /// and what it wraps, for the child alone.
    tree: Box<dyn ChildWrapper>,
    /// The job was terminated.
    ended: bool,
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
        Ok(Self { tree, ended: false })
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

    /// Waits for the child, and after a kill of the tree also for the rest of it,
    /// up to two seconds: a process that is being ended still holds the
    /// folder it runs in, and Windows deletes no such folder.
    ///
    /// # Errors
    ///
    /// As [`std::process::Child::wait`].
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        let status = self.tree.inner_mut().wait()?;
        if std::mem::take(&mut self.ended) {
            let deadline = Instant::now() + TREE_GONE_LIMIT;
            while matches!(self.tree.try_wait(), Ok(None)) {
                if Instant::now() >= deadline {
                    tracing::warn!(pid = self.id(), "a process of a killed tree still runs");
                    break;
                }
                std::thread::sleep(TREE_GONE_POLL);
            }
        }
        Ok(status)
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
        self.ended = true;
        if let Err(error) = self.tree.start_kill() {
            tracing::warn!(pid = self.id(), %error, "terminating the job of a child failed");
        }
    }
}
