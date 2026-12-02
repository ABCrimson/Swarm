//! The `swarmd` binary's startup raise of the soft open-file limit
//! (`ensure_open_file_limit` in `src/main.rs`) on Linux: each case runs
//! the real binary in its own process under a `ulimit` set by `sh`, so the
//! limits of this test process and its other tests are untouched.
#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

/// The bound on the wait for the daemon to start.
const WAIT: Duration = Duration::from_secs(20);

/// The soft limit `swarmd` raises itself to: `FD_SETSIZE`.
const TARGET: u64 = 1024;

/// `swarmd` on an ephemeral loopback port and a fresh data directory,
/// started by `sh` after `limits` (shell `ulimit` commands) ran, and its
/// stderr up to the "swarmd started" line.
struct Daemon {
    child: Child,
    stderr: String,
    _dir: tempfile::TempDir,
}

impl Daemon {
    fn start(limits: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(format!(
                "{limits} && exec \"$0\" --bind 127.0.0.1:0 --data-dir \"$1\""
            ))
            .arg(env!("CARGO_BIN_EXE_swarmd"))
            .arg(dir.path().join("data"))
            .env_remove("RUST_LOG")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let (lines_tx, lines) = mpsc::channel();
        let stderr = child.stderr.take().unwrap();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                let Ok(line) = line else { break };
                if lines_tx.send(line).is_err() {
                    break;
                }
            }
        });
        let mut daemon = Self {
            child,
            stderr: String::new(),
            _dir: dir,
        };
        loop {
            match lines.recv_timeout(WAIT) {
                Ok(line) => {
                    daemon.stderr.push_str(&line);
                    daemon.stderr.push('\n');
                    if line.contains("swarmd started") {
                        return daemon;
                    }
                }
                Err(error) => panic!(
                    "swarmd did not start ({error}); stderr so far:\n{}",
                    daemon.stderr
                ),
            }
        }
    }

    /// The soft and hard open-file limits of the running daemon, from
    /// `/proc/<pid>/limits` (`None` for unlimited).
    fn open_file_limits(&self) -> (Option<u64>, Option<u64>) {
        let limits = std::fs::read_to_string(format!("/proc/{}/limits", self.child.id())).unwrap();
        let line = limits
            .lines()
            .find(|line| line.starts_with("Max open files"))
            .unwrap();
        let mut values = line["Max open files".len()..]
            .split_whitespace()
            .map(|value| value.parse().ok());
        (values.next().unwrap(), values.next().unwrap())
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        // Only this test's own child, by its handle.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A shell's low soft limit (macOS gives 256) is raised to `FD_SETSIZE`,
/// or to the hard limit when that is lower, and not past it, so every
/// child the daemon starts inherits a limit `select()` can use.
#[test]
fn test_a_low_soft_limit_is_raised_to_fd_setsize() {
    let daemon = Daemon::start("ulimit -Sn 256");
    let (soft, hard) = daemon.open_file_limits();
    let reachable = hard.map_or(TARGET, |hard| hard.min(TARGET));
    assert_eq!(soft, Some(reachable), "stderr:\n{}", daemon.stderr);
    assert!(
        !daemon.stderr.contains("open-file limit"),
        "{}",
        daemon.stderr
    );
}

/// A soft limit already raised to the hard limit is kept, so the children
/// inherit it as it is: where the hard limit is above `FD_SETSIZE`, a limit
/// `select()` cannot cover.
#[test]
fn test_a_soft_limit_at_the_hard_limit_is_kept() {
    let daemon = Daemon::start("ulimit -Sn \"$(ulimit -Hn)\"");
    let (soft, hard) = daemon.open_file_limits();
    assert_eq!(soft, hard, "stderr:\n{}", daemon.stderr);
}

/// A hard limit below what the default connection limits need leaves the
/// soft limit at the hard limit, and the daemon warns with both numbers.
#[test]
fn test_a_hard_limit_below_the_need_is_reached_and_warned_about() {
    let daemon = Daemon::start("ulimit -Sn 256 && ulimit -Hn 300");
    assert_eq!(daemon.open_file_limits(), (Some(300), Some(300)));
    assert!(
        daemon
            .stderr
            .contains("the soft open-file limit is below what the connection limits need"),
        "{}",
        daemon.stderr
    );
    assert!(daemon.stderr.contains("soft=300"), "{}", daemon.stderr);
    assert!(daemon.stderr.contains("needed=816"), "{}", daemon.stderr);
}
