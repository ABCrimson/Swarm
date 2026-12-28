//! The Windows half of [`super`]: a tree is the job object that its child is in.

mod job;

use std::io;
use std::os::windows::process::CommandExt;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus};

use job::Job;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

/// A child in a job object of its own, from `tree_kill::spawn`. Dropping it ends
/// nothing: the job has no limit, and lives on with the processes in it.
#[derive(Debug)]
pub struct TreeChild {
    child: Child,
    /// The job around the child and what it started.
    job: Job,
}

impl TreeChild {
    /// Starts `command` in a job of its own.
    pub(super) fn start(mut command: Command) -> io::Result<Self> {
        // Without it a console program that the windowless desktop app starts
        // (`claude`, `codex`, `node`, `git`) opens a window of its own.
        command.creation_flags(CREATE_NO_WINDOW);
        let job = Job::new()?;
        let child = job.spawn(&mut command)?;
        Ok(Self { child, job })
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

    /// The child's status if it has exited. What it started may still run.
    ///
    /// # Errors
    ///
    /// As [`Child::try_wait`].
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// Waits for the child alone.
    ///
    /// # Errors
    ///
    /// As [`Child::wait`].
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait()
    }

    /// Kills the child alone. It is left for the caller to wait for.
    ///
    /// # Errors
    ///
    /// As [`Child::kill`].
    pub fn kill(&mut self) -> io::Result<()> {
        self.child.kill()
    }

    /// Whether the child has exited.
    pub(crate) fn has_exited(&mut self) -> bool {
        !super::is_running(self)
    }

    /// Terminates the job, also when the child has exited.
    #[expect(
        clippy::needless_pass_by_ref_mut,
        reason = "the unix twin first reaps the child, which needs `&mut`"
    )]
    pub(crate) fn end_tree(&mut self) {
        if let Err(error) = self.job.terminate() {
            tracing::warn!(pid = self.id(), %error, "terminating the job of a child failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead as _, BufReader, ErrorKind, Read as _, Write as _};
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::time::Duration;

    use windows_sys::Win32::System::Threading::CREATE_BREAKAWAY_FROM_JOB;

    use super::super::spawn;
    use super::*;

    /// Set for the processes that these tests start from their own program.
    const HELPER: &str = "SWARM_TEST_TREE_HELPER";

    /// This test program, to run nothing but the test `name` of this module.
    fn helper(name: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().expect("a path"));
        command
            .args(["--exact", "--nocapture"])
            .arg(format!("worker::tree_kill::windows::tests::{name}"))
            .env(HELPER, "1");
        command
    }

    fn is_helper() -> bool {
        std::env::var_os(HELPER).is_some()
    }

    /// A command line for `cmd.exe`.
    fn cmd(line: &str) -> Command {
        let mut command = Command::new("cmd.exe");
        command.args(["/d", "/c"]).raw_arg(line);
        command.stdin(Stdio::null()).stderr(Stdio::null());
        command
    }

    /// Passes on the lines of `pipe`, and hangs up when nobody holds it any more.
    fn follow(pipe: ChildStdout) -> mpsc::Receiver<String> {
        let (tell, told) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                let _ = tell.send(line);
            }
        });
        told
    }

    /// Waits for a line with `word` in it.
    fn hear(told: &mpsc::Receiver<String>, word: &str) {
        while !told
            .recv_timeout(Duration::from_mins(1))
            .expect("the child runs")
            .contains(word)
        {}
    }

    /// Waits until nobody holds the pipe any more, and says whether that came.
    fn let_go(told: &mpsc::Receiver<String>) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match told.recv_timeout(left) {
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return true,
                Err(mpsc::RecvTimeoutError::Timeout) => return false,
            }
        }
    }

    /// A process can end while its threads start children: a daemon that is
    /// killed, a program whose `main` returns. A child that then stays behind
    /// without ever having run holds what it inherited for ever, here the pipe.
    #[test]
    fn test_a_process_that_ends_while_it_starts_children_leaves_none_that_never_ran() {
        if is_helper() {
            for _ in 0..4 {
                std::thread::spawn(|| {
                    loop {
                        if let Ok(mut child) = spawn(cmd("echo here")) {
                            let _ = child.wait();
                        }
                    }
                });
            }
            let _ = std::io::stdin().read(&mut [0]);
            return;
        }
        for round in 0..24 {
            let mut command = helper(
                "test_a_process_that_ends_while_it_starts_children_leaves_none_that_never_ran",
            );
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            let mut process = spawn(command).expect("the helper starts");
            let stdin = process.take_stdin();
            let told = follow(process.take_stdout().expect("a pipe"));
            hear(&told, "here");
            std::thread::sleep(Duration::from_millis(round * 7 % 40));
            if round % 2 == 0 {
                process.kill().expect("the helper is killed");
            }
            // The end of its stdin lets the `main` of the others return.
            drop(stdin);
            process.wait().expect("the helper is reaped");
            let let_go = let_go(&told);
            process.end_tree();
            assert!(let_go, "round {round}: a child holds the helper's pipe");
        }
    }

    /// The first thing that the child does is to start a program, which then
    /// holds its stdout for a minute, unless it is in the job that is ended.
    #[test]
    fn test_what_a_child_starts_at_once_is_in_its_job() {
        for round in 0..8 {
            let mut command = cmd(r"%SystemRoot%\System32\ping.exe -n 60 127.0.0.1");
            command.stdout(Stdio::piped());
            let mut child = spawn(command).expect("cmd starts");
            let told = follow(child.take_stdout().expect("a pipe"));
            hear(&told, "127.0.0.1");
            child.end_tree();
            assert!(let_go(&told), "round {round}: ping outlived the job");
            assert_eq!(child.wait().expect("cmd is reaped").code(), Some(1));
        }
    }

    /// The helper is in a job, and so is the program that it starts in a job of
    /// its own.
    #[test]
    fn test_a_start_outside_the_job_is_refused_and_one_in_a_job_within_it_is_not() {
        const NAME: &str =
            "test_a_start_outside_the_job_is_refused_and_one_in_a_job_within_it_is_not";
        if is_helper() {
            let mut inside = spawn(cmd("exit 7")).expect("a job in a job");
            assert_eq!(inside.wait().expect("cmd is reaped").code(), Some(7));
            let outside = cmd("exit")
                .creation_flags(CREATE_BREAKAWAY_FROM_JOB)
                .spawn();
            let refused = outside.expect_err("it left the job");
            assert_eq!(refused.kind(), ErrorKind::PermissionDenied);
            return;
        }
        let mut command = helper(NAME);
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        let (status, said, failed) = run(spawn(command).expect("the helper starts"), "");
        assert!(status.success(), "{said}{failed}");
        assert!(said.contains("1 passed"), "it ran: {said}");
    }

    /// Writes `input` to the child and reads what it says.
    fn run(mut child: TreeChild, input: &str) -> (ExitStatus, String, String) {
        if let Some(mut stdin) = child.take_stdin() {
            stdin.write_all(input.as_bytes()).expect("the child reads");
        }
        let (mut out, mut err) = (String::new(), String::new());
        let (stdout, stderr) = (child.take_stdout(), child.take_stderr());
        stdout
            .expect("a pipe")
            .read_to_string(&mut out)
            .expect("text");
        stderr
            .expect("a pipe")
            .read_to_string(&mut err)
            .expect("text");
        (child.wait().expect("the child is reaped"), out, err)
    }

    /// A batch file, which runs through `cmd.exe`, gets its pipes, arguments,
    /// environment and folder, and its exit code comes back.
    #[test]
    fn test_a_batch_file_gets_all_that_the_command_says() {
        let (dir, _guard) = crate::test_support::temp_dir("tree batch");
        let batch = dir.join("say it.cmd");
        let lines = [
            "@echo off",
            "echo %1 %2 %SWARM_TEST_SAID%",
            "echo %CD%",
            "findstr x",
            "echo wrong 1>&2",
            "exit /b 3",
        ];
        std::fs::write(&batch, lines.join("\r\n")).expect("the file is written");
        let mut command = Command::new(&batch);
        command
            .args(["two words", "a&b"])
            .env("SWARM_TEST_SAID", "in the environment")
            .current_dir(&dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (status, said, failed) = run(spawn(command).expect("it starts"), "a\nxyz\n");
        let said: Vec<&str> = said.lines().collect();
        let folder = dir.display().to_string();
        assert_eq!(
            said,
            [r#""two words" "a&b" in the environment"#, &folder, "xyz"]
        );
        assert_eq!((failed.trim(), status.code()), ("wrong", Some(3)));
    }

    /// An argument reaches a program as it was given, quotes, spaces and all.
    #[test]
    fn test_arguments_arrive_as_they_were_given() {
        let given = [
            "",
            "two words",
            r#"a "quoted" one"#,
            r"ends in \",
            r#"\" %PATH% ^&"#,
        ];
        let mut command = Command::new("node");
        command
            .args([
                "-e",
                "console.log(JSON.stringify(process.argv.slice(1)))",
                "--",
            ])
            .args(given)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (_, said, failed) = run(spawn(command).expect("node starts"), "");
        let arrived: Vec<String> = serde_json::from_str(&said).expect(&failed);
        assert_eq!(arrived, given);
    }

    #[test]
    fn test_a_program_that_is_not_there_is_not_found() {
        let error = spawn(Command::new("swarm-test-no-such-program")).expect_err("no program");
        assert_eq!(error.kind(), ErrorKind::NotFound);
    }
}
