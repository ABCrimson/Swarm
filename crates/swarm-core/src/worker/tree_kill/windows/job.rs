//! A Windows job object, by the two calls that std has no counterpart for. They are
//! the only `unsafe` in this workspace outside tests.

use std::io;
use std::os::windows::io::{AsRawHandle, HandleOrNull, OwnedHandle};
use std::os::windows::process::{CommandExt, ProcThreadAttributeList};
use std::process::{Child, Command};
use std::ptr;

use windows_sys::Win32::System::JobObjects::{CreateJobObjectW, TerminateJobObject};
use windows_sys::Win32::System::Threading::PROC_THREAD_ATTRIBUTE_JOB_LIST;

/// A job without a name and without a limit: dropping it ends nothing, and it
/// lives on with the processes in it.
#[derive(Debug)]
pub(super) struct Job(OwnedHandle);

impl Job {
    /// Makes an empty job, whose handle no child inherits.
    pub(super) fn new() -> io::Result<Self> {
        #[expect(unsafe_code, reason = "std cannot make a job object")]
        // SAFETY: both pointers may be null, for a handle that is not inherited and
        // a job without a name. What is returned is null or a handle that this
        // call opened and nothing else owns.
        let job =
            unsafe { HandleOrNull::from_raw_handle(CreateJobObjectW(ptr::null(), ptr::null())) };
        // Null converts to an error that does not say why.
        OwnedHandle::try_from(job)
            .map(Self)
            .map_err(|_| io::Error::last_os_error())
    }

    /// Starts `command` in this job. Windows puts the process in as it makes it,
    /// so there is no moment at which it is outside.
    pub(super) fn spawn(&self, command: &mut Command) -> io::Result<Child> {
        // The value is a list of handles, here of one: an `OwnedHandle` is laid out
        // as the handle that it owns. The attributes borrow it, as Windows asks.
        let attributes = ProcThreadAttributeList::build()
            .attribute(PROC_THREAD_ATTRIBUTE_JOB_LIST as usize, &self.0)
            .finish()?;
        command.spawn_with_attributes(&attributes)
    }

    /// Ends every process in the job, with exit code 1.
    pub(super) fn terminate(&self) -> io::Result<()> {
        #[expect(unsafe_code, reason = "std cannot end a job object")]
        // SAFETY: the handle is open for as long as `self` lives, and it is one of a
        // job with every right, because `new` made that.
        let ended = unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) };
        if ended == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}
