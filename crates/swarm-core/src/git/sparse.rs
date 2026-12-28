//! What the patterns of a sparse checkout leave out of a worktree.
//!
//! Git marks such a file "skip worktree" in the index and does not write it to
//! the disk. The mark can be lost: `git restore --staged` makes a new entry, and
//! `git update-index` takes any. Then git calls the file deleted, although nobody
//! deleted it and the patterns still say that it is not to be there. So
//! [`left_out`] asks for the patterns, and both readers of a worktree take the
//! index's word for such a file, as they do for one with the mark: a page shows
//! it so, and a commit holds it so.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::Path;
use std::time::Duration;

use super::cli::{self, Bounds, Env, READ_TIMEOUT, args_in};
use super::sealed::no_fetch;
use crate::error::AppError;

/// Whether nothing stands at `path`.
pub(super) fn is_absent(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|error| {
        matches!(
            error.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
        )
    })
}

/// Those of `paths` that the patterns of a sparse checkout keep out of `worktree`.
/// None, when it is no sparse checkout, or when git is older than 2.41 and cannot
/// say it: a file that is gone is a deleted one then. The index is not loaded, and
/// no program is started.
///
/// # Errors
///
/// [`AppError::GitTimeout`] after `timeout`, and [`AppError::Git`] when git could
/// not be started.
pub(super) fn left_out<'a>(
    worktree: &Path,
    paths: impl IntoIterator<Item = &'a [u8]>,
    timeout: Duration,
) -> Result<HashSet<&'a [u8]>, AppError> {
    let mut paths: HashSet<&[u8]> = paths.into_iter().collect();
    if paths.is_empty() {
        return Ok(paths);
    }
    let ask = |args: &[&str], stdin: Option<&[u8]>, max_stdout| {
        cli::run_bounded(
            &args_in(worktree, args),
            &Bounds {
                env: Env::Also(&no_fetch()),
                stdin,
                max_stdout,
                timeout: timeout.min(READ_TIMEOUT),
            },
        )
    };
    // The patterns stay in their file when a sparse checkout ends.
    let is_sparse = ["config", "--type=bool", "--get", "core.sparseCheckout"];
    if ask(&is_sparse, None, 1024)?.output.stdout_trimmed() != "true" {
        return Ok(HashSet::new());
    }
    let asked: Vec<u8> = paths
        .iter()
        .flat_map(|path| path.iter().copied().chain([0]))
        .collect();
    let kept = ask(
        &["sparse-checkout", "check-rules", "-z"],
        Some(&asked),
        asked.len(),
    )?;
    if kept.cut || !kept.output.success() {
        return Ok(HashSet::new());
    }
    for path in kept.output.stdout.split(|&byte| byte == 0) {
        paths.remove(path);
    }
    Ok(paths)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{TempRepo, git_in};

    #[test]
    fn test_the_patterns_say_what_is_left_out_while_they_are_in_use() {
        let repo = TempRepo::new("sparse-patterns");
        repo.write("in/a b.txt", "x\n");
        repo.write("out/\u{fc}.txt", "x\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-qm", "two"]);
        let worktree = repo.add_worktree("wt", "swarm/sparse");
        let paths = ["in/a b.txt", "out/\u{fc}.txt", "out/not there", "README.md"];
        let told = || {
            let paths = paths.iter().map(|path| path.as_bytes());
            let mut told: Vec<_> = left_out(&worktree, paths, READ_TIMEOUT)
                .unwrap()
                .into_iter()
                .map(|path| String::from_utf8_lossy(path).into_owned())
                .collect();
            told.sort();
            told
        };
        assert!(told().is_empty(), "no sparse checkout");
        git_in(&worktree, &["sparse-checkout", "set", "--cone", "in"]);
        assert_eq!(told(), ["out/not there", "out/\u{fc}.txt"]);
        let patterns = ["sparse-checkout", "set", "--no-cone", "/*", "!/in/"];
        git_in(&worktree, &patterns);
        assert_eq!(told(), ["in/a b.txt"]);
        // Its patterns are still there.
        git_in(&worktree, &["sparse-checkout", "disable"]);
        assert!(told().is_empty(), "no sparse checkout any more");
    }

    #[test]
    fn test_only_what_is_not_there_is_absent() {
        let repo = TempRepo::new("sparse-absent");
        assert!(!is_absent(repo.root()));
        assert!(!is_absent(&repo.root().join("README.md")));
        assert!(is_absent(&repo.root().join("a/b")));
        assert!(is_absent(&repo.root().join("README.md/b")));
    }
}
