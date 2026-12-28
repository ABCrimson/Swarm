//! The index as it was, after a commit that was refused.
//!
//! A commit of what a page showed has to stage it first, and then it can still be
//! refused: a file was written meanwhile, or a hook says no. What was staged for it
//! is not what the person staged. So [`Undo`] keeps a copy of the index from before
//! the first change and puts it back.
//!
//! Somebody else can have staged a file in between. That stays: the copy gets every
//! entry that is another one now at a path that the commit did not touch, but not
//! its marks, which git takes from no list: a file that was only announced
//! meanwhile (`git add -N`) is staged as an empty one then. What stays too are the
//! objects, which `git gc` takes away when it finds that nothing names them, and
//! what a hook has done to files.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::fs::{self, File, FileTimes};
use std::io;
use std::path::{Path, PathBuf};

use super::error::ShipError;
use super::reads;
use super::seal::{OWN_INDEX, failed};
use crate::error::AppError;
use crate::git::cli::{self, GitOutput, SCAN_TIMEOUT};
use crate::git::sealed::{PrivateDir, no_fetch};
use crate::git::{RepoLocks, repo};

/// See the module doc.
pub(super) struct Undo {
    worktree: PathBuf,
    /// The commit that was checked out.
    head: String,
    index: PathBuf,
    /// Holds the copy, unless there was no index.
    private: PrivateDir,
    had_index: bool,
    /// What the commit stages and unstages.
    touched: BTreeSet<String>,
}

/// What an index has at each path: `<tag> <mode> <object> <stage>`, one for each
/// stage. The tag says how the entry is marked.
type Entries = BTreeMap<Vec<u8>, Vec<Vec<u8>>>;

impl Undo {
    /// Keeps the index of `worktree`, where `head` is checked out, before anything is
    /// done to `touched`.
    ///
    /// # Errors
    ///
    /// When the index cannot be found or read, or the copy not be written.
    pub(super) fn keep(
        worktree: &Path,
        head: &str,
        touched: BTreeSet<String>,
    ) -> Result<Self, AppError> {
        let index = repo::locate(worktree)?.git_dir.join("index");
        let private = PrivateDir::create(&std::path::absolute(std::env::temp_dir())?)?;
        let had_index = match File::open(&index) {
            Ok(mut now) => {
                let mut copy = File::create_new(private.path().join("index"))?;
                io::copy(&mut now, &mut copy)?;
                set_modified_as(&copy, &now)?;
                true
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error.into()),
        };
        Ok(Self {
            worktree: worktree.to_owned(),
            head: head.to_owned(),
            index,
            private,
            had_index,
            touched,
        })
    }

    /// Puts the index back after `error`, and says in its output when that did not
    /// work.
    pub(super) fn after(&self, error: &mut ShipError, locks: &RepoLocks, repo_root: &Path) {
        let Err(cause) = locks.run_serialized(repo_root, || self.put_back()) else {
            return;
        };
        tracing::warn!(error = %cause, "ship: the index was not put back after a refusal");
        let told = "What Was Staged For This Commit Is Still Staged. Nothing Is Lost: Read The Changes Again.";
        error.output = Some(match error.output.take() {
            Some(output) => format!("{output}\n{told}"),
            None => told.to_owned(),
        });
    }

    fn put_back(&self) -> Result<(), AppError> {
        // Somebody committed, so the index goes with that commit.
        if repo::head_sha(&self.worktree).unwrap_or_default() != self.head {
            return Ok(());
        }
        let lock = Lock::take(&self.index)?;
        let kept = self.private.path().join("index");
        let in_kept = [("GIT_INDEX_FILE", kept.clone().into_os_string())];
        let before = if self.had_index {
            self.entries(&in_kept)?
        } else {
            Entries::new()
        };
        // The copy goes back also when the two are alike: a listing does not tell a
        // file that `git add -N` announced from an empty one that is staged.
        let of_others = self.of_others(&before, &self.entries(&[])?);
        if !of_others.is_empty() {
            let args = [
                &OWN_INDEX[..],
                &["update-index", "--replace", "-z", "--index-info"],
            ]
            .concat();
            let written = self.git(&args, &in_kept, Some(&of_others))?;
            if !written.success() {
                return Err(failed("update-index", &written));
            }
        }
        if self.had_index || !of_others.is_empty() {
            return lock.replace_with(&kept);
        }
        match fs::remove_file(&self.index) {
            // Nothing was staged after all.
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            removed => removed.map_err(Into::into),
        }
    }

    /// What others have changed since, as `git update-index --index-info` takes it.
    fn of_others(&self, before: &Entries, now: &Entries) -> Vec<u8> {
        let paths: BTreeSet<&Vec<u8>> = before.keys().chain(now.keys()).collect();
        let mut info = Vec::new();
        for path in paths {
            if before.get(path) == now.get(path) || self.is_touched(path) {
                continue;
            }
            // Mode 0 takes the path out, with every stage of it.
            let gone = format!("0 {}", "0".repeat(self.head.len().max(40))).into_bytes();
            let entries = now.get(path).into_iter().flatten();
            // Without the tag and the space behind it.
            for entry in [&gone[..]]
                .into_iter()
                .chain(entries.map(|entry| &entry[2..]))
            {
                info.extend([entry, b"\t", path, b"\0"].concat());
            }
        }
        info
    }

    /// Whether the commit did something to `path`: `git add d` takes `d/f` out, and
    /// `git add d/f` takes `d` out.
    fn is_touched(&self, path: &[u8]) -> bool {
        let path = String::from_utf8_lossy(path);
        let is_below = |path: &str| {
            let mut folders = path.match_indices('/').map(|(at, _)| &path[..at]);
            folders.any(|folder| self.touched.contains(folder))
        };
        self.touched.contains(path.as_ref())
            || is_below(&path)
            || self
                .touched
                .range(format!("{path}/")..)
                .next()
                .is_some_and(|next| {
                    next.strip_prefix(path.as_ref())
                        .is_some_and(|rest| rest.starts_with('/'))
                })
    }

    fn entries(&self, env: &[(&'static str, OsString)]) -> Result<Entries, AppError> {
        let listed = self.git(&["ls-files", "-v", "--stage", "-z"], env, None)?;
        if !listed.success() {
            return Err(failed("ls-files", &listed));
        }
        let mut entries = Entries::new();
        for record in listed.stdout.split(|&byte| byte == 0) {
            if let Some((entry, path)) = record.split_once(|&byte| byte == b'\t') {
                let at_path = entries.entry(path.to_vec()).or_default();
                at_path.push(entry.to_vec());
            }
        }
        Ok(entries)
    }

    fn git(
        &self,
        args: &[&str],
        env: &[(&'static str, OsString)],
        stdin: Option<&[u8]>,
    ) -> Result<GitOutput, AppError> {
        let env = [&no_fetch()[..], env].concat();
        cli::run_with_env(&reads(&self.worktree, args), &env, stdin, SCAN_TIMEOUT)
    }
}

/// `index.lock`, as git takes it: while it is there nobody else writes the index.
struct Lock {
    index: PathBuf,
    path: PathBuf,
}

impl Lock {
    fn take(index: &Path) -> Result<Self, AppError> {
        let path = index.with_file_name("index.lock");
        match File::create_new(&path) {
            Ok(_) => Ok(Self {
                index: index.to_owned(),
                path,
            }),
            // In git's words, which `RepoLocks` tries once more for.
            Err(error) => Err(AppError::Git(format!(
                "Unable to create index.lock: {error}"
            ))),
        }
    }

    /// Writes `kept` as the index. Its time stays: git looks into a file again that
    /// is not older than the index, because its time says nothing then.
    fn replace_with(self, kept: &Path) -> Result<(), AppError> {
        let mut from = File::open(kept)?;
        let mut to = File::options()
            .write(true)
            .truncate(true)
            .open(&self.path)?;
        io::copy(&mut from, &mut to)?;
        #[cfg(unix)]
        if let Ok(now) = fs::metadata(&self.index) {
            to.set_permissions(now.permissions())?;
        }
        set_modified_as(&to, &from)?;
        drop(to);
        fs::rename(&self.path, &self.index)
            .map_err(|error| AppError::Git(format!("Unable to replace by index.lock: {error}")))
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        // Gone when it has become the index.
        if let Err(error) = fs::remove_file(&self.path)
            && error.kind() != io::ErrorKind::NotFound
        {
            tracing::warn!(lock = %self.path.display(), %error, "ship: a lock was left behind");
        }
    }
}

fn set_modified_as(file: &File, other: &File) -> io::Result<()> {
    file.set_times(FileTimes::new().set_modified(other.metadata()?.modified()?))
}

#[cfg(test)]
mod tests {
    use super::super::ShipErrorKind;
    use super::*;
    use crate::git::test_support::{TempRepo, git_in};

    fn touched(paths: &[&str]) -> BTreeSet<String> {
        paths.iter().map(|&path| path.to_owned()).collect()
    }

    #[test]
    fn test_a_folder_and_a_file_of_one_name_are_both_touched() {
        let repo = TempRepo::new("undo-touched");
        let undo = Undo::keep(repo.root(), "", touched(&["d", "e/f/g", "h"])).unwrap();
        for path in ["d", "d/x", "d/x/y", "e", "e/f", "e/f/g", "h"] {
            assert!(undo.is_touched(path.as_bytes()), "{path}");
        }
        for path in ["d.txt", "e/f/h", "e/x", "e-", "a", "i"] {
            assert!(!undo.is_touched(path.as_bytes()), "{path}");
        }
    }

    /// A worktree without an index has none after a refusal, whether or not the commit
    /// came to make one.
    #[test]
    fn test_an_index_that_was_not_there_is_gone_again() {
        let repo = TempRepo::new("undo-none");
        let head = repo::head_sha(repo.root()).unwrap();
        fs::write(repo.root().join("new.txt"), "new").unwrap();
        let index = repo.root().join(".git/index");
        fs::remove_file(&index).unwrap();
        let undo = Undo::keep(repo.root(), &head, touched(&["new.txt"])).unwrap();
        for is_staged in [false, true] {
            if is_staged {
                git_in(repo.root(), &["add", "new.txt"]);
            }
            assert_eq!(index.exists(), is_staged, "the control");
            undo.put_back().unwrap();
            assert!(!index.exists());
        }
    }

    /// While somebody else holds the index it cannot be put back, and that is told.
    #[test]
    fn test_an_index_that_cannot_be_put_back_is_told() {
        let repo = TempRepo::new("undo-locked");
        let head = repo::head_sha(repo.root()).unwrap();
        let undo = Undo::keep(repo.root(), &head, touched(&["new.txt"])).unwrap();
        fs::write(repo.root().join("new.txt"), "new").unwrap();
        fs::write(repo.root().join("other.txt"), "other").unwrap();
        git_in(repo.root(), &["add", "new.txt", "other.txt"]);
        let staged = || git_in(repo.root(), &["diff", "--cached", "--name-only"]).stdout_trimmed();
        let refuse = || {
            let mut error = ShipError::new(ShipErrorKind::HookFailed, "No.");
            undo.after(&mut error, &RepoLocks::new(), repo.root());
            error.output
        };

        let lock = undo.index.with_file_name("index.lock");
        fs::write(&lock, "").unwrap();
        let told = refuse().unwrap();
        assert!(
            told.starts_with("What Was Staged For This Commit Is Still Staged."),
            "{told}"
        );
        assert_eq!(staged(), "new.txt\nother.txt");
        assert!(lock.exists(), "it is not ours");

        fs::remove_file(&lock).unwrap();
        assert_eq!(refuse(), None);
        assert_eq!(staged(), "other.txt", "what somebody else staged");
        assert!(!lock.exists());

        // After a commit the index is that commit's.
        git_in(repo.root(), &["add", "new.txt"]);
        git_in(repo.root(), &["commit", "-qm", "of somebody"]);
        assert_eq!(refuse(), None);
        assert_eq!(staged(), "");
    }
}
