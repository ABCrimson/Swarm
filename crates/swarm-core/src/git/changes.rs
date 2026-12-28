//! What a thread changed: its worktree beside the commit it began at.
//!
//! The repository is an agent's and may be hostile, so every git command here
//! runs in a private git directory (`sealed`), and every file of the worktree
//! is opened through no link (`inside`). What Ship would refuse to commit is
//! named with Ship's reason and not shown, also under a new name. Nothing here
//! reads as "nothing changed" when the read could not be finished: it is an
//! error, or the list says that it is cut.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::cli::{Bounded, GitOutput, READ_TIMEOUT, SCAN_TIMEOUT, subcommand};
use super::index_file::{MAX_HELD, MAX_WRITTEN, Room, wrong_name};
use super::inside::{Blocked, Found, Known, Way, folded, link_above, read_at_most};
use super::sealed::{
    MAX_PIECE, Sealed, is_ignored, late, may_list_others, refused, too_many, unfinished,
};
use super::ship::{MAX_STAGED_FILE_BYTES, withheld};
use crate::error::AppError;

const GONE: &str = "This Thread's Worktree Is Gone, So Its Files Cannot Be Compared.";
const NOT_HERE: &str =
    "Some Of This Thread's First Files Are Not On This Machine, So Its Files Cannot Be Compared.";
const NO_BASE: &str = "The Commit This Thread Began At Is No Longer In The Repository, So Its Files Cannot Be Compared.";

/// Why there is no patch, where nothing is withheld.
const UNCHANGED: &str = "This File Does Not Differ From Where The Thread Began.";
const NOT_FOUND: &str = "Not Shown: Not Every File Could Be Listed, And This One Was Not Found.";
const NO_FILE: &str = "Not Shown: It Is No Longer A File Of This Worktree.";

/// Why a file is named and not shown, beside Ship's own reasons.
const INEXACT_NAME: &str = "Its Name Cannot Be Shown Exactly";
const BEHIND_LINK: &str = "Behind A Link, Which Is Not Followed";
const UNSURE: &str = "Too Many Files Changed To Rule Out A Renamed Credential";
const UNSURE_BEHIND_LINK: &str = "Could Be A Credential From Behind A Link";
const UNREADABLE: &str = "It Could Not Be Read";
const SUBMODULE: &str = "A Submodule, With A History Of Its Own";
const NO_SUCH_NAME: &str = "Its Name Is Not Possible On Windows";
const TOO_LARGE: &str = "It Is Too Large To Be Compared Here";
const NOT_HELD: &str = "Its Content Is Not On This Machine";
const FILTERED: &str = "Kept By A Git Filter, Which Is Not Run Here";

/// Why a list has no files that git does not know: see [`may_list_others`].
const NEEDS_NEWER_GIT: &str = "New Files Are Only Listed With Git 2.55 Or Newer";

/// The most files in one list.
const MAX_FILES: usize = 2000;
/// The most that git may write of one listing.
const MAX_LISTING: usize = 4 * 1024 * 1024;
/// The most that is read to count the lines of the untracked files of one list.
const MAX_COUNTED: u64 = 32 * 1024 * 1024;
/// The most that git may write of the attributes of the listed files.
const MAX_ATTRIBUTES: usize = 4 * MAX_LISTING;
/// The most that git may write where it has nothing to say.
const MAX_SILENCE: usize = 1024;
/// The most of a patch that is shown.
const MAX_PATCH: usize = 1024 * 1024;
const MAX_PATCH_LINES: usize = 20_000;
/// A file with a NUL in its first bytes is binary, as for git.
const LOOKED_AT_FOR_NUL: usize = 8000;

/// The modes of git that a plain file, an executable one, a link and a submodule
/// have.
const PLAIN: &str = "100644";
#[cfg(unix)]
const EXECUTABLE: &str = "100755";
const LINK: &str = "120000";
const SUBMODULE_MODE: &str = "160000";

/// What a worktree holds now, beside the commit it began at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerChanges {
    /// The commit that the worktree began at.
    pub base_commit: String,
    /// `None` on a branch that has no commit.
    pub head_commit: Option<String>,
    /// By path. Empty means that git finds nothing that differs. Ignored files are
    /// not looked at. As for `git status`, a file whose size and times are those in
    /// the index counts as unchanged. One that is not on the disk because the index
    /// marks it "skip worktree", or a sparse checkout leaves it out, is what the
    /// index has for it. `not_compared` names what git was kept from looking at.
    pub files: Vec<ChangedFile>,
    /// What may differ and was not looked at, by path. A folder stands for what the
    /// index has below it. One that `files` lists
    /// too differs for another reason: its record in the index does.
    pub not_compared: Vec<NotCompared>,
    /// Whether more files differ, or may differ, than are listed here.
    pub truncated: bool,
    /// Why, in Title Case, when a person can do something about it: git is too old
    /// to be asked for new files. `None` otherwise.
    pub why_truncated: Option<String>,
}

/// A path of the worktree that was not compared with anything.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotCompared {
    /// As [`ChangedFile::path`].
    pub path: String,
    /// Why, in Title Case.
    pub why: String,
}

/// One file that differs from the commit the thread began at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    /// Its path in the worktree, with `/` between its parts.
    pub path: String,
    /// Its path at the base, for a renamed file.
    pub previous_path: Option<String>,
    /// What became of it, as far as git could see: a file that could not be
    /// looked at is a deleted one for git, and is withheld for that reason.
    pub status: ChangeStatus,
    /// Lines; `None` when they were not counted (a binary, withheld or very large file).
    pub insertions: Option<u64>,
    /// As [`Self::insertions`].
    pub deletions: Option<u64>,
    /// Whether git, or a NUL near its beginning, says that it is no text.
    pub binary: bool,
    /// Not in the index: git does not know the file yet or any more, or it stands
    /// in the place of a submodule.
    pub untracked: bool,
    /// Why its contents are not shown, in Title Case; `None` when they can be asked for.
    pub withheld: Option<String>,
}

/// What became of a file since the thread began.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeStatus {
    /// It was not there, or what was there has another path now.
    Added,
    /// Its text, its mode or its kind differs, or it only left the index.
    Modified,
    /// It is not there any more, or it left the index and an ignore file names it.
    Deleted,
    /// It had another path.
    Renamed,
}

/// What a thread changed in one file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    /// Git's unified patch of the one file, three lines of context; lossy UTF-8.
    /// Empty when the file is as it was.
    pub patch: String,
    /// Whether the patch goes on after its last line here.
    pub truncated: bool,
}

/// The limits of one read; tests set smaller ones.
#[derive(Clone, Copy)]
struct Caps {
    files: usize,
    /// Bytes of each listing.
    listing: usize,
    /// Bytes read to count the lines of untracked files.
    counted: u64,
    /// `git diff -l`: git looks through at most this number squared of pairs.
    renames: u32,
    /// For a comparison that has a cheaper one after it.
    compared: Duration,
    /// What git may allocate in one piece, beside what the index needs.
    piece: u64,
    /// For the listing of untracked files.
    untracked: Duration,
    /// Whether git may make that listing.
    lists_others: fn() -> bool,
    /// Bytes of a patch.
    patch: usize,
    patch_lines: usize,
}

const CAPS: Caps = Caps {
    files: MAX_FILES,
    listing: MAX_LISTING,
    counted: MAX_COUNTED,
    renames: 1000,
    compared: SCAN_TIMEOUT,
    piece: MAX_PIECE,
    untracked: READ_TIMEOUT,
    lists_others: may_list_others,
    patch: MAX_PATCH,
    patch_lines: MAX_PATCH_LINES,
};

/// What `worktree` holds now, beside `base`, the full id of the commit it began at.
/// Git goes where the `.git` there says, so the caller has asked
/// [`super::belongs`] first, also for [`file_diff`].
///
/// Blocks for up to a minute; async callers run it inside
/// `tokio::task::spawn_blocking`.
///
/// # Errors
///
/// * [`AppError::ThreadRead`]: the two cannot be compared; the text says why.
/// * [`AppError::GitTimeout`]: they were not compared in time.
/// * [`AppError::Git`], [`AppError::Io`]: git or the disk failed otherwise.
pub fn changes(worktree: &Path, base: &str) -> Result<WorkerChanges, AppError> {
    changes_within(worktree, base, CAPS)
}

fn changes_within(worktree: &Path, base: &str, caps: Caps) -> Result<WorkerChanges, AppError> {
    let mut read = ThreadRead::open(worktree, base, caps)?;
    let comparison = read.compare(true)?;
    let untracked = read.untracked(&comparison)?;
    let moved = read.moved(&comparison, &untracked.paths)?;
    let mut truncated = comparison.cut || untracked.cut;
    let mut entries = read.told(comparison.entries, untracked.paths, &moved);
    let mut not_compared = read.not_compared();
    truncated |= entries.len().max(not_compared.len()) > caps.files;
    not_compared.truncate(caps.files);
    entries.truncate(caps.files);
    entries.sort_by(|a, b| a.path.cmp(&b.path));

    let facts = read.facts(&entries)?;
    let mut room = caps.counted;
    let files = entries
        .into_iter()
        .zip(facts)
        .map(|(entry, facts)| read.listed(entry, &facts, moved.unsure, &mut room))
        .collect();
    Ok(WorkerChanges {
        base_commit: base.to_owned(),
        head_commit: read.sealed.head().map(str::to_owned),
        files,
        not_compared,
        truncated,
        why_truncated: (!(caps.lists_others)()).then(|| NEEDS_NEWER_GIT.to_owned()),
    })
}

/// What a thread that began at `base` changed in `path`, a path that
/// [`changes`] lists, or would list if its list had no end. Nothing else is
/// opened, and no other spelling of the path finds it. A path in a folder that
/// the list names as a whole gets the reason that the list gives.
///
/// Blocks for up to a minute, like [`changes`].
///
/// # Errors
///
/// As [`changes`]; and [`AppError::ThreadRead`] says why a file is not shown:
/// it does not differ, or it is withheld.
pub fn file_diff(worktree: &Path, base: &str, path: &Path) -> Result<FileDiff, AppError> {
    // What the list shows is UTF-8.
    let path = path.to_str().ok_or_else(|| said(UNCHANGED))?;
    file_diff_within(worktree, base, path, CAPS)
}

fn file_diff_within(
    worktree: &Path,
    base: &str,
    path: &str,
    caps: Caps,
) -> Result<FileDiff, AppError> {
    let mut read = ThreadRead::open(worktree, base, caps)?;
    let (entry, unsure) = read.entry(path)?;
    let facts = read.facts(std::slice::from_ref(&entry))?.pop();
    let facts = facts.ok_or_else(unanswered)?;
    let (why, now) = read.describe(&entry, &facts, unsure);
    if let Some(why) = why {
        return Err(not_shown(why));
    }
    let after = after(&entry, now, read.sealed.trusts_mode())?;
    read.patch(&entry, after, facts.is_called_binary)
}

/// A file as it is at the base.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Original {
    mode: String,
    oid: String,
}

/// The lines that git counted in one file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Counts {
    Lines { insertions: u64, deletions: u64 },
    Binary,
}

/// One file that differs, before it was looked at.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Entry {
    path: String,
    previous_path: Option<String>,
    /// For a new file, the path of one like it at the base that cannot be looked
    /// at. It may have been that one, or not.
    like: Option<String>,
    status: ChangeStatus,
    untracked: bool,
    original: Option<Original>,
    /// As git found it in the worktree; `None` when it is gone or git does not
    /// know it.
    mode: Option<String>,
    /// The object that the index has for it, when that is what git compared: the
    /// file is as the index has it, or is not meant to be on the disk.
    indexed: Option<String>,
    counts: Option<Counts>,
}

impl Entry {
    fn untracked(path: String, like: Option<String>) -> Self {
        Self {
            path,
            previous_path: None,
            like,
            status: ChangeStatus::Added,
            untracked: true,
            original: None,
            mode: None,
            indexed: None,
            counts: None,
        }
    }

    fn is_submodule(&self) -> bool {
        let original = self.original.as_ref().map(|original| &original.mode);
        [original, self.mode.as_ref()]
            .into_iter()
            .flatten()
            .any(|mode| mode == SUBMODULE_MODE)
    }
}

/// What `git diff` said of the worktree and the base.
struct Comparison {
    entries: Vec<Entry>,
    /// Git was stopped before it had said everything.
    cut: bool,
    /// Git did not look at every pair that could be a rename.
    renames_skipped: bool,
}

/// The files that git does not know, and what is a file or a link where the index
/// has a submodule.
struct Untracked {
    paths: BTreeSet<String>,
    /// There are more, or may be.
    cut: bool,
}

/// What became of the credentials that are gone from their paths.
struct Moved {
    /// The new, untracked path of each that was found, with its old one.
    pairs: HashMap<String, String>,
    /// The untracked path of each file that is like one that cannot be looked at,
    /// with the path of that.
    like: HashMap<String, String>,
    /// Why an added file could be one of them that was not found, if it could.
    unsure: Option<&'static str>,
}

/// What has to be known of an entry to judge it, beside its name.
struct Facts {
    /// Whether a filter keeps the file in another form than the worktree has.
    is_filtered: bool,
    /// Whether an attribute tells git to call the file binary.
    is_called_binary: bool,
    /// Its size at the base.
    original_bytes: Option<u64>,
    /// The size of what the index has, if that is here.
    indexed_bytes: Option<u64>,
}

/// What stands at the path of an entry now.
enum Now {
    File {
        file: File,
        bytes: u64,
    },
    Link {
        target: String,
    },
    Nothing,
    /// Nothing, as in a sparse checkout, and git compared what the index has.
    Indexed,
    /// Something that is not shown.
    Unknown,
    /// It could not be opened, or a directory above it could not.
    Unreadable,
    /// It was not looked at.
    Unseen,
}

/// The new side of a patch.
struct After {
    mode: String,
    text: Text,
}

enum Text {
    /// What was read from the disk.
    Read(Vec<u8>),
    /// An object of the repository, by its id.
    Stored(String),
}

/// How a comparison ended that has a cheaper one after it.
enum Tried {
    Done(Bounded),
    /// Git gave up.
    Failed,
    /// It took too much of the time.
    Late,
}

/// One read of a thread's worktree.
struct ThreadRead {
    sealed: Sealed,
    base: String,
    caps: Caps,
    known: Known,
    /// What the base has behind links of the worktree. Git is asked nothing more
    /// about it: it would follow them.
    behind_links: Vec<Entry>,
    /// What the index has and the base has not, as `git diff --raw -z` says it.
    added: Vec<u8>,
    /// The paths of the base that this system does not have; lossy UTF-8.
    nameless: BTreeSet<String>,
    /// What differs and cannot be opened, by path. Git gives up over one, so the
    /// copied index does not have it.
    unread: HashMap<String, Entry>,
}

impl ThreadRead {
    fn open(worktree: &Path, base: &str, caps: Caps) -> Result<Self, AppError> {
        let until = Instant::now() + SCAN_TIMEOUT;
        match fs::symlink_metadata(worktree) {
            Ok(meta) if meta.is_dir() => {}
            Err(error) if !is_absent(&error) => return Err(error.into()),
            _ => return Err(said(GONE)),
        }
        // A name, or a part of an id, could mean another commit tomorrow.
        if !is_object_id(base) {
            return Err(said(NO_BASE));
        }
        let sealed = Sealed::open_within(worktree, until, caps.piece)?;
        let is_there = ["cat-file", "-e", &format!("{base}^{{commit}}")];
        let looked = sealed.run(&is_there, None, MAX_SILENCE)?;
        if !looked.output.success() {
            let is_missing = looked
                .output
                .raw_stderr()
                .contains("Not a valid object name");
            return Err(if is_missing {
                said(NO_BASE)
            } else {
                failure("cat-file", &looked.output)
            });
        }
        let mut read = Self {
            known: Known::of(sealed.root().to_owned(), until),
            sealed,
            base: base.to_owned(),
            caps,
            behind_links: Vec::new(),
            added: Vec::new(),
            nameless: BTreeSet::new(),
            unread: HashMap::new(),
        };
        read.count_base()?;
        read.compare_index()?;
        Ok(read)
    }

    /// Counts the files of the base, before git is given it to compare. A few
    /// small trees can stand for more than git has memory for.
    fn count_base(&self) -> Result<(), AppError> {
        let mut room = Room::new(MAX_WRITTEN);
        let counted = self.sealed.names_below(&self.base, &mut |name| {
            room.has_entry(name.len())
                .then_some(())
                .ok_or_else(too_many)
        })?;
        succeeded(&["ls-tree"], counted).map(drop)
    }

    /// Compares the index with the base, for what git must not be asked about
    /// the worktree and what it does not say of it.
    ///
    /// Git looks for the attributes of a file that is gone in the directories of
    /// its name, wherever that leads. So a base with a name that no entry of an
    /// index may have is refused, and git is kept from the files of the base whose
    /// directory is a link now, and from those whose name this system does not
    /// have. Of the names of the index [`Sealed`] took care: it has no wrong one,
    /// and none that a link leads away.
    fn compare_index(&mut self) -> Result<(), AppError> {
        let base = self.base.clone();
        let mut args = vec!["diff", "--cached", "--raw", "-z", "--no-abbrev"];
        args.extend(["--no-renames", "--diff-filter=AD"]);
        // Also what is only announced, by `git add -N`.
        args.push("--ita-visible-in-index");
        args.extend(["--no-ext-diff", "--no-textconv", "--no-color", &base, "--"]);
        let mut room = Room::new(MAX_HELD);
        let mut keep = |len| room.has_name(len).then_some(()).ok_or_else(too_many);
        let mut kept_away = BTreeSet::new();
        let mut record: Option<Vec<u8>> = None;
        let ran = self.sealed.stream(&args, &mut |field| {
            // After each record comes the one path of it.
            let Some(header) = record.take() else {
                record = Some(field.to_owned());
                return Ok(());
            };
            let path = field;
            if let Some(why) = wrong_name(path, 0, false) {
                let name = String::from_utf8_lossy(path);
                return Err(AppError::Git(format!(
                    "the commit this thread began at cannot be compared: {why}: {name:?}"
                )));
            }
            let header = header.strip_prefix(b":").ok_or_else(no_record)?;
            let entry = parse_record(header, &mut std::iter::once(path));
            let (_, entry) = entry.ok_or_else(no_record)?;
            if entry.status == ChangeStatus::Added {
                keep(header.len() + path.len())?;
                for part in [header, path] {
                    self.added.extend_from_slice(part);
                    self.added.push(0);
                }
                return Ok(());
            }
            let mut away = match self.known.way(path).map_err(|_| late("diff".to_owned()))? {
                Way::Open | Way::ShortName { link: None } => return Ok(()),
                Way::NoName(at) => {
                    keep(2 * path.len())?;
                    self.nameless.insert(entry.path);
                    kept_away.insert(at.to_owned());
                    return Ok(());
                }
                Way::BehindLink(at) | Way::ShortName { link: Some(at) } => at.to_owned(),
            };
            keep(size_of::<Entry>() + 2 * path.len())?;
            // What is behind the link, and not the link.
            away.push(b'/');
            kept_away.insert(away);
            self.behind_links.push(entry);
            Ok(())
        })?;
        succeeded(&args, ran)?;
        self.sealed.keep_away(kept_away)
    }

    /// What git was kept from comparing: the submodules with something in their
    /// folder, because only its own repository knows which commit that is at, and
    /// that is not asked; what has no name on this system; what is too large; and the
    /// folders of a sparse index whose files nobody can name here.
    fn not_compared(&self) -> Vec<NotCompared> {
        let submodules = self.sealed.submodules().iter();
        let submodules = submodules
            .filter(|submodule| !submodule.is_empty)
            .map(|submodule| (&submodule.path, SUBMODULE));
        let nameless = self.sealed.nameless().iter().chain(&self.nameless);
        let unheld = self.sealed.unheld().iter();
        let by_path: BTreeMap<&str, &str> = submodules
            .chain(nameless.map(|path| (path, NO_SUCH_NAME)))
            .chain(self.sealed.too_large().iter().map(|path| (path, TOO_LARGE)))
            .map(|(path, why)| (path.as_str(), why))
            .chain(unheld.map(|folder| (folder.trim_end_matches('/'), NOT_HELD)))
            .collect();
        by_path
            .into_iter()
            .map(|(path, why)| NotCompared {
                path: path.to_owned(),
                why: why.to_owned(),
            })
            .collect()
    }

    /// Runs git in the private directory. Its failure is an error here, and
    /// [`Bounded::cut`] is not.
    fn git(
        &self,
        args: &[&str],
        stdin: Option<&[u8]>,
        max_stdout: usize,
    ) -> Result<Bounded, AppError> {
        succeeded(args, self.sealed.run(args, stdin, max_stdout)?)
    }

    /// [`Self::git`], for an answer that is of no use in part.
    fn whole(
        &self,
        args: &[&str],
        stdin: Option<&[u8]>,
        max_stdout: usize,
    ) -> Result<GitOutput, AppError> {
        let ran = self.git(args, stdin, max_stdout)?;
        if ran.cut {
            return Err(AppError::Git(format!(
                "`git {}` said more than {max_stdout} bytes",
                subcommand(args)
            )));
        }
        Ok(ran.output)
    }

    /// The worktree beside the base, as far as git knows its files.
    ///
    /// Git reads the files that differ, to count their lines and to find a
    /// renamed one, and gives up over one that it cannot read or that is too
    /// large for it. So the unreadable ones are left out, and told as such. If that
    /// does not do, or it takes git more than half of the time that is left, it
    /// looks only for files that were renamed as they are, and in the end only for
    /// what needs no file to be read.
    fn compare(&mut self, with_counts: bool) -> Result<Comparison, AppError> {
        let limit = format!("-l{}", self.caps.renames);
        let counts = if with_counts { "--numstat" } else { "--raw" };
        let best = ["--find-renames", &limit, counts];
        let mut tried = self.try_diff(&best)?;
        if matches!(tried, Tried::Failed) && self.leave_out_unreadable()? {
            tried = self.try_diff(&best)?;
        }
        let is_less = !matches!(tried, Tried::Done(_));
        if is_less {
            tried = self.try_diff(&["--find-renames=100%", &limit, counts])?;
        }
        let ran = match tried {
            Tried::Done(ran) => ran,
            Tried::Failed | Tried::Late => succeeded(&["diff"], self.plain_diff()?)?,
        };
        let mut entries = Vec::new();
        for entry in parse_listing(&ran.output.stdout, ran.cut)? {
            self.put_apart(entry, &mut entries)?;
        }
        entries.extend_from_slice(&self.behind_links);
        if !ran.cut {
            self.add_unread(&mut entries)?;
        }
        let said = ran.output.raw_stderr();
        Ok(Comparison {
            entries,
            cut: ran.cut,
            renames_skipped: is_less || said.contains("rename detection was skipped"),
        })
    }

    /// [`Self::diff`], for which it is no error that git gives up, or needs more
    /// than half of the time that is left.
    fn try_diff(&self, how: &[&str]) -> Result<Tried, AppError> {
        let limit = self.caps.compared.min(self.sealed.time_left() / 2);
        match self.diff(&[], how, limit) {
            Ok(ran) if has_failed(&ran) => Ok(Tried::Failed),
            Ok(ran) => Ok(Tried::Done(ran)),
            Err(AppError::Git(why)) => {
                tracing::debug!(why, "a comparison gives way to a cheaper one");
                Ok(Tried::Failed)
            }
            Err(AppError::GitTimeout { .. }) if !self.sealed.time_left().is_zero() => {
                Ok(Tried::Late)
            }
            Err(error) => Err(error),
        }
    }

    /// [`Self::diff`] without a look into any file. Git would compare the text of
    /// one that seems to differ, in case that only its times do, but those were
    /// sorted out when the copied index was refreshed.
    fn plain_diff(&self) -> Result<Bounded, AppError> {
        let as_refreshed = ["-c", "diff.autoRefreshIndex=false"];
        self.diff(&as_refreshed, &["--no-renames"], SCAN_TIMEOUT)
    }

    /// What git finds between the base and the worktree within `limit`, told
    /// `how` and with `settings`. Its failure is no error here.
    fn diff(&self, settings: &[&str], how: &[&str], limit: Duration) -> Result<Bounded, AppError> {
        let mut args = settings.to_vec();
        args.extend(["diff", "--raw", "-z", "--no-abbrev"]);
        args.extend(how);
        args.extend(["--no-ext-diff", "--no-textconv", "--no-color"]);
        args.extend([&self.base, "--"]);
        self.sealed.run_within(limit, &args, self.caps.listing)
    }

    /// Takes the files that differ and cannot be opened out of the copied index,
    /// and keeps them in `unread`. `false` when there is none.
    fn leave_out_unreadable(&mut self) -> Result<bool, AppError> {
        let ran = self.plain_diff()?;
        if has_failed(&ran) {
            return Ok(false);
        }
        let mut paths = Vec::new();
        let mut fields = ended_by_nul(&ran.output.stdout);
        while let Some(record) = fields.next() {
            let record = record.strip_prefix(b":").ok_or_else(no_record)?;
            let Some((path, entry)) = parse_record(record, &mut fields) else {
                // It was cut in this one.
                break;
            };
            if entry.mode.is_none() || entry.is_submodule() || !self.is_unreadable(path)? {
                continue;
            }
            paths.extend_from_slice(path);
            paths.push(0);
            self.unread.insert(entry.path.clone(), entry);
        }
        if paths.is_empty() {
            return Ok(false);
        }
        self.sealed.take_out(&paths)?;
        Ok(true)
    }

    /// Whether something is at `path`, git's own name, that cannot be looked at.
    fn is_unreadable(&mut self, path: &[u8]) -> Result<bool, AppError> {
        match self.known.find_bytes(path) {
            Err(Blocked::Late) => Err(late("diff".to_owned())),
            found => Ok(matches!(found, Err(Blocked::Io(_)))),
        }
    }

    /// Adds `entry` to `entries`. Git takes what it cannot look at for deleted,
    /// and may say that it was renamed to a file that is like it. Nobody can know
    /// that, so these are two entries. One that it was not given because it is too
    /// large is none: it was not compared. And what was in a folder that
    /// [`Sealed::unheld`] names may be there still, so it is the old name of nothing.
    fn put_apart(&mut self, mut entry: Entry, entries: &mut Vec<Entry>) -> Result<(), AppError> {
        if entry.status == ChangeStatus::Deleted && self.sealed.too_large().contains(&entry.path) {
            return Ok(());
        }
        if let Some(old) = &entry.previous_path
            && (self.sealed.too_large().contains(old) || self.sealed.is_unheld(old))
        {
            entry.like = entry.previous_path.take();
            entry.status = ChangeStatus::Added;
            entry.counts = None;
            entry.original = None;
        }
        if let Some(old) = entry.previous_path.clone()
            && self.is_unreadable(old.as_bytes())?
        {
            entry.like = entry.previous_path.take();
            entry.status = ChangeStatus::Added;
            entry.counts = None;
            let old = Entry {
                path: entry.like.clone().unwrap_or_default(),
                previous_path: None,
                like: None,
                status: ChangeStatus::Deleted,
                untracked: false,
                original: entry.original.take(),
                mode: None,
                indexed: None,
                counts: None,
            };
            entries.push(self.as_unread(old));
        }
        entries.push(self.as_unread(entry));
        Ok(())
    }

    /// `entry`, or what is known of it when git was not shown its file.
    fn as_unread(&self, entry: Entry) -> Entry {
        match self.unread.get(&entry.path) {
            Some(unread) if entry.status == ChangeStatus::Deleted => unread.clone(),
            _ => entry,
        }
    }

    /// Adds to `entries`, which are all that git told, what the base does not have
    /// and git cannot look at. It says nothing of that.
    fn add_unread(&mut self, entries: &mut Vec<Entry>) -> Result<(), AppError> {
        let known: HashSet<&str> = entries.iter().map(|entry| entry.path.as_str()).collect();
        // What was taken out for it, whether or not it can be read by now.
        let left_out = self.unread.values();
        let left_out = left_out.filter(|entry| !known.contains(entry.path.as_str()));
        let mut unread: Vec<Entry> = left_out.cloned().collect();
        let added = std::mem::take(&mut self.added);
        let mut fields = ended_by_nul(&added);
        while let Some(record) = fields.next() {
            let (path, entry) = parse_record(record, &mut fields).ok_or_else(no_record)?;
            if !known.contains(entry.path.as_str())
                && !self.unread.contains_key(&entry.path)
                && self.is_unreadable(path)?
            {
                unread.push(entry);
            }
        }
        drop(fields);
        self.added = added;
        entries.extend(unread);
        Ok(())
    }

    /// The files that git does not know, without the ignored ones. Git says
    /// them only when it has all of them, so a listing that runs out of its time
    /// has none, and one that git may not make has no time. Of a directory that it
    /// cannot read it says so and goes on.
    fn untracked(&mut self, comparison: &Comparison) -> Result<Untracked, AppError> {
        let mut untracked = self.list_untracked()?;
        if untracked.cut {
            self.add_still_there(comparison, &mut untracked.paths)?;
        }
        Ok(untracked)
    }

    fn list_untracked(&mut self) -> Result<Untracked, AppError> {
        let replaced = self.sealed.replaced().iter().cloned();
        let args = ["ls-files", "--others", "--exclude-standard", "-z"];
        let limit = if (self.caps.lists_others)() {
            self.caps.untracked.min(self.sealed.time_left() / 2)
        } else {
            Duration::ZERO
        };
        let ran = match self.sealed.run_within(limit, &args, self.caps.listing) {
            Err(AppError::GitTimeout { .. }) if !self.sealed.time_left().is_zero() => {
                return Ok(Untracked {
                    paths: replaced.collect(),
                    cut: true,
                });
            }
            ran => succeeded(&args, ran?)?,
        };
        let mut paths: BTreeSet<String> = replaced.collect();
        for name in ended_by_nul(&ran.output.stdout) {
            // Git walks into a junction. What is there is not the worktree's.
            let link = link_above(name, &mut self.known);
            let link = link.map_err(|_| late("ls-files".to_owned()))?;
            paths.insert(String::from_utf8_lossy(link.unwrap_or(name)).into_owned());
        }
        // Git knows these, and only its copy of the index does not.
        let too_large = self.sealed.too_large();
        paths.retain(|path| !self.unread.contains_key(path) && !too_large.contains(path));
        Ok(Untracked {
            paths,
            cut: ran.cut || ran.output.raw_stderr().lines().any(names_unread_directory),
        })
    }

    /// Adds to `untracked` what git calls deleted in `comparison`, and what only
    /// left the index and is still there. A whole listing has it already, unless
    /// an ignore file names it.
    fn add_still_there(
        &mut self,
        comparison: &Comparison,
        untracked: &mut BTreeSet<String>,
    ) -> Result<(), AppError> {
        // Where the case of a name does not count, a file that only got another
        // one is found under both.
        let same = |path| {
            if cfg!(any(windows, target_os = "macos")) {
                Cow::from(folded(path))
            } else {
                Cow::from(path)
            }
        };
        let (gone, here): (Vec<&Entry>, Vec<&Entry>) = comparison
            .entries
            .iter()
            .partition(|entry| entry.status == ChangeStatus::Deleted);
        let here: HashSet<Cow<'_, str>> = here.iter().map(|entry| same(&entry.path)).collect();
        let mut there = Vec::new();
        for entry in gone {
            let is_known = untracked.contains(&entry.path) || here.contains(&same(&entry.path));
            match self.look_at(&entry.path) {
                Now::Unseen => return Err(late("ls-files".to_owned())),
                Now::File { .. } | Now::Link { .. } if !is_known => there.push(&*entry.path),
                _ => {}
            }
        }
        if there.is_empty() {
            return Ok(());
        }
        let args = ["check-ignore", "-z", "--stdin"];
        // A name that begins with `:` would be read as more than a name.
        let asked: Vec<String> = there.iter().map(|path| format!("./{path}\0")).collect();
        let asked = asked.concat();
        let ran = self
            .sealed
            .run(&args, Some(asked.as_bytes()), asked.len())?;
        // Exit status 1 says that none is ignored.
        if ran.cut || !matches!(ran.output.status.code(), Some(0 | 1)) {
            return Err(unfinished("check-ignore", &ran));
        }
        let ignored: HashSet<&[u8]> = ended_by_nul(&ran.output.stdout).collect();
        let there = there.into_iter();
        untracked.extend(
            there
                .filter(|path| !ignored.contains(format!("./{path}").as_bytes()))
                .map(str::to_owned),
        );
        Ok(())
    }

    /// Looks for the new names of the credentials that `comparison` says are
    /// deleted. Git pairs a rename only with a path of the index, which does not
    /// have what `mv` made: so the untracked paths are added to the private one.
    fn moved(
        &mut self,
        comparison: &Comparison,
        untracked: &BTreeSet<String>,
    ) -> Result<Moved, AppError> {
        let mut moved = Moved {
            pairs: HashMap::new(),
            like: HashMap::new(),
            unsure: comparison.cut.then_some(UNSURE),
        };
        let lost: HashSet<&str> = comparison
            .entries
            .iter()
            .filter(|entry| is_lost_credential(entry, untracked))
            .map(|entry| entry.path.as_str())
            .collect();
        if lost.is_empty() {
            return Ok(moved);
        }
        let is_lost = |entry: &Entry| lost.contains(entry.path.as_str());
        let mut unsure_if = |so: bool, why| moved.unsure = moved.unsure.or(so.then_some(why));
        unsure_if(comparison.renames_skipped, UNSURE);
        unsure_if(self.behind_links.iter().any(is_lost), UNSURE_BEHIND_LINK);

        let empty = empty_blob(&self.base);
        let mut records = Vec::new();
        for path in untracked.iter().filter(|path| self.can_be_moved_to(path)) {
            records.extend_from_slice(format!("{PLAIN} {empty}\t{path}\0").as_bytes());
        }
        if records.is_empty() {
            return Ok(moved);
        }
        let add = ["update-index", "-z", "--index-info"];
        let added = self.sealed.run(&add, Some(&records), MAX_SILENCE)?;
        let is_added = added.output.success();
        unsure_if(!is_added || is_ignored(&added.output), UNSURE);
        if !is_added {
            return Ok(moved);
        }
        let second = self.compare(false)?;
        unsure_if(second.cut || second.renames_skipped, UNSURE);
        for entry in second.entries {
            let (old, found) = match (entry.previous_path, entry.like) {
                (Some(old), _) => (old, &mut moved.pairs),
                (None, Some(old)) => (old, &mut moved.like),
                (None, None) => continue,
            };
            if lost.contains(old.as_str()) && untracked.contains(&entry.path) {
                found.insert(entry.path, old);
            }
        }
        Ok(moved)
    }

    /// Whether an untracked path is asked about in [`Self::moved`]. The others
    /// are withheld whatever they were called, or have no text to show.
    fn can_be_moved_to(&self, path: &str) -> bool {
        !path.contains(char::REPLACEMENT_CHARACTER)
            && !path.ends_with('/')
            && fs::symlink_metadata(self.sealed.root().join(path))
                .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_STAGED_FILE_BYTES)
    }

    /// The entry that the list has, or would have, for `path` or for the other
    /// repository that `path` is in, and why an added file could be a renamed
    /// credential, if it could. `path` is a client's: it is compared with what git
    /// found, and git is never asked for it.
    fn entry(&mut self, path: &str) -> Result<(Entry, Option<&'static str>), AppError> {
        let mut comparison = self.compare(false)?;
        let lacks_credential = comparison
            .entries
            .iter()
            .any(|entry| is_lost_credential(entry, &BTreeSet::new()));
        let found = comparison.entries.iter().position(|entry| {
            entry.path == path
                && match entry.status {
                    ChangeStatus::Modified | ChangeStatus::Renamed => true,
                    ChangeStatus::Added => !lacks_credential,
                    // It may only have left the index.
                    ChangeStatus::Deleted => false,
                }
        });
        if let Some(index) = found {
            let unsure = comparison.cut.then_some(UNSURE);
            return Ok((comparison.entries.swap_remove(index), unsure));
        }
        let untracked = self.untracked(&comparison)?;
        let moved = self.moved(&comparison, &untracked.paths)?;
        let mut entries = self.told(comparison.entries, untracked.paths, &moved);
        let is_at_or_in = |folder: &str| {
            let rest = path.strip_prefix(folder);
            rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        };
        let found = entries
            .iter()
            .position(|entry| entry.path == path)
            .or_else(|| {
                // Git names another repository by its folder, and says nothing of what is in it.
                entries.iter().position(|entry| {
                    let folder = entry.path.strip_suffix('/');
                    entry.untracked && folder.is_some_and(is_at_or_in)
                })
            });
        if let Some(index) = found {
            return Ok((entries.swap_remove(index), moved.unsure));
        }
        let not_compared = self.not_compared();
        if let Some(it) = not_compared.iter().find(|it| is_at_or_in(&it.path)) {
            return Err(not_shown(&it.why));
        }
        Err(said(if comparison.cut || untracked.cut {
            NOT_FOUND
        } else {
            UNCHANGED
        }))
    }

    /// [`joined`], without the files of the base that git says are deleted because
    /// it was not given the folder of the index that they are in:
    /// [`Self::not_compared`] names that folder.
    fn told(&self, compared: Vec<Entry>, untracked: BTreeSet<String>, moved: &Moved) -> Vec<Entry> {
        let mut entries = joined(compared, untracked, moved);
        entries.retain(|entry| {
            entry.status != ChangeStatus::Deleted || !self.sealed.is_unheld(&entry.path)
        });
        entries
    }

    /// The patch between what `entry` was at the base and `after`; `None` when it
    /// is gone. Both sides are put into the private directory, and git compares
    /// these two and nothing else: with a path to compare it would also show
    /// what is below that path.
    fn patch(
        &self,
        entry: &Entry,
        after: Option<After>,
        is_called_binary: bool,
    ) -> Result<FileDiff, AppError> {
        let has_nul_now = match after.as_ref().map(|after| &after.text) {
            Some(Text::Read(text)) => has_nul(text),
            Some(Text::Stored(oid)) if is_called_binary => self.begins_with_nul(oid)?,
            Some(Text::Stored(_)) | None => false,
        };
        let original = entry.original.as_ref();
        let had_nul = || original.map_or(Ok(false), |original| self.begins_with_nul(&original.oid));
        let is_text = is_called_binary && !has_nul_now && !had_nul()?;
        let after = match after {
            Some(After {
                mode,
                text: Text::Stored(oid),
            }) => Some((mode, oid)),
            Some(After {
                mode,
                text: Text::Read(text),
            }) => {
                let as_it_is = mode == LINK;
                if !as_it_is && self.leaves_line_ends(&entry.path)? {
                    self.sealed.keep_line_ends()?;
                }
                let path = format!("--path={}", entry.path);
                let how = if as_it_is { "--no-filters" } else { &path };
                let store = ["hash-object", "-w", "--stdin", how];
                let stored = self.whole(&store, Some(&text), MAX_SILENCE)?;
                Some((mode, stored.stdout_trimmed()))
            }
            None => None,
        };

        self.sealed.forget_index()?;
        if let Some(Original { mode, oid }) = &entry.original {
            let path = entry.previous_path.as_ref().unwrap_or(&entry.path);
            self.add_to_index(mode, oid, path)?;
        }
        // The file at the base is an object of the repository, which this run
        // does not see.
        let tree = self
            .whole(&["write-tree", "--missing-ok"], None, MAX_SILENCE)?
            .stdout_trimmed();
        self.sealed.forget_index()?;
        if let Some((mode, oid)) = &after {
            self.add_to_index(mode, oid, &entry.path)?;
        }

        let mut args = vec!["diff", "--cached", "--no-ext-diff", "--no-textconv"];
        args.extend(["--no-color", "--find-renames"]);
        if is_text {
            args.push("--text");
        }
        args.extend([&tree, "--"]);
        let ran = self.git(&args, None, self.caps.patch)?;
        Ok(shown(&ran.output.stdout, ran.cut, self.caps.patch_lines))
    }

    fn add_to_index(&self, mode: &str, oid: &str, path: &str) -> Result<(), AppError> {
        let what = format!("{mode},{oid},{path}");
        let add = ["update-index", "--add", "--cacheinfo", &what];
        self.whole(&add, None, MAX_SILENCE)?;
        Ok(())
    }

    /// Whether the file `oid` of the repository is binary, by what it begins with.
    fn begins_with_nul(&self, oid: &str) -> Result<bool, AppError> {
        let read = ["cat-file", "blob", oid];
        let ran = self.git(&read, None, LOOKED_AT_FOR_NUL)?;
        Ok(has_nul(&ran.output.stdout))
    }

    /// Whether git leaves the line ends of the file at `path` alone although it
    /// would convert those of a new one: it has CRLF in the index, and no
    /// attribute says that it is text. `hash-object` does not look there.
    fn leaves_line_ends(&self, path: &str) -> Result<bool, AppError> {
        let ask = ["ls-files", "--eol", "-z", "--", path];
        let output = self.whole(&ask, None, self.caps.listing.max(MAX_LISTING))?;
        // `i/<in the index> w/<on the disk> attr/<attributes> TAB <path> NUL`. A
        // path is also the name of everything below it.
        Ok(ended_by_nul(&output.stdout).any(|record| {
            let record = String::from_utf8_lossy(record);
            let Some((says, of)) = record.split_once('\t') else {
                return false;
            };
            let attributes = says.split_once("attr/").map_or("", |(_, rest)| rest.trim());
            of == path
                && (says.starts_with("i/crlf") || says.starts_with("i/mixed"))
                && (attributes.is_empty() || attributes.starts_with("text=auto"))
        }))
    }

    /// What git knows of each of `entries`, in their order.
    fn facts(&mut self, entries: &[Entry]) -> Result<Vec<Facts>, AppError> {
        let sizes = self.sizes(entries)?;
        let attributes = self.attributes(entries)?;
        Ok(entries
            .iter()
            .zip(attributes)
            .map(|(entry, (filter, diff))| Facts {
                is_filtered: !matches!(filter.as_str(), "unspecified" | "unset"),
                is_called_binary: diff == "unset",
                original_bytes: entry
                    .original
                    .as_ref()
                    .and_then(|original| sizes.get(&original.oid).copied()),
                indexed_bytes: entry
                    .indexed
                    .as_ref()
                    .and_then(|oid| sizes.get(oid).copied()),
            })
            .collect())
    }

    /// The attributes `filter` and `diff` of each of `entries`, in their order.
    /// Git reads them from the directories above a file, also through a link, so
    /// nothing behind one is asked about, and is as if it had none.
    fn attributes(&mut self, entries: &[Entry]) -> Result<Vec<(String, String)>, AppError> {
        let known = &mut self.known;
        let paths = entries.iter().map(|entry| entry.path.as_str());
        let paths = paths.map(|path| Ok((!is_behind_link(path, known)?).then_some(path)));
        let paths: io::Result<Vec<Option<&str>>> = paths.collect();
        let paths = paths.map_err(|_| late("check-attr".to_owned()))?;
        let asked: Vec<&str> = paths.iter().flatten().copied().collect();
        let mut answers = self.asked_attributes(&asked)?.into_iter();
        let none = || ("unspecified".to_owned(), "unspecified".to_owned());
        let answer = |path: Option<&str>| path.map_or_else(|| Some(none()), |_| answers.next());
        let all: Option<Vec<_>> = paths.into_iter().map(answer).collect();
        all.ok_or_else(unanswered)
    }

    fn asked_attributes(&self, paths: &[&str]) -> Result<Vec<(String, String)>, AppError> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let args = ["check-attr", "-z", "--stdin", "filter", "diff"];
        let output = self.whole(&args, Some(&nul_ended(paths)), MAX_ATTRIBUTES)?;
        // `<path> NUL <attribute> NUL <value> NUL`, twice for each path.
        let fields: Vec<&[u8]> = ended_by_nul(&output.stdout).collect();
        let (answers, rest) = fields.as_chunks::<6>();
        if answers.len() != paths.len() || !rest.is_empty() {
            return Err(unanswered());
        }
        let text = |field: &[u8]| String::from_utf8_lossy(field).into_owned();
        Ok(answers
            .iter()
            .map(|[_, _, filter, _, _, diff]| (text(filter), text(diff)))
            .collect())
    }

    /// The sizes of what `entries` were at the base and of what the index has for
    /// them, by object id. Of the second ones those are left out that are not here.
    fn sizes(&self, entries: &[Entry]) -> Result<HashMap<String, u64>, AppError> {
        let originals: BTreeSet<&str> = entries
            .iter()
            .filter_map(|entry| entry.original.as_ref())
            .filter(|original| original.mode != SUBMODULE_MODE)
            .map(|original| original.oid.as_str())
            .collect();
        let indexed = entries.iter().filter(|entry| !entry.is_submodule());
        let indexed = indexed.filter_map(|entry| entry.indexed.as_deref());
        let oids: BTreeSet<&str> = originals.iter().copied().chain(indexed).collect();
        if oids.is_empty() {
            return Ok(HashMap::new());
        }
        let stdin: String = oids.iter().flat_map(|oid| [*oid, "\n"]).collect();
        let args = ["cat-file", "--batch-check=%(objectname) %(objectsize)"];
        let output = self.whole(&args, Some(stdin.as_bytes()), MAX_LISTING)?;
        let mut sizes = HashMap::new();
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            match line.split_once(' ') {
                Some((oid, "missing")) if originals.contains(oid) => return Err(said(NOT_HERE)),
                Some((_, "missing")) => {}
                Some((oid, size)) if let Ok(size) = size.parse() => {
                    sizes.insert(oid.to_owned(), size);
                }
                _ => {
                    return Err(AppError::Git(
                        "unexpected `git cat-file --batch-check` line".to_owned(),
                    ));
                }
            }
        }
        Ok(sizes)
    }

    /// Why `entry` is not shown, and what stands at its path now. The file of a
    /// name that is not shown is not opened. `unsure` says why an added file
    /// could be a renamed credential, if it could.
    fn describe(
        &mut self,
        entry: &Entry,
        facts: &Facts,
        unsure: Option<&'static str>,
    ) -> (Option<&'static str>, Now) {
        if let Some(why) = self.refused_name(entry) {
            return (Some(why), Now::Unseen);
        }
        let now = match entry.status {
            // For git a file that it cannot look at is gone too.
            ChangeStatus::Deleted => match self.look_at(&entry.path) {
                Now::Unreadable => Now::Unreadable,
                _ => Now::Nothing,
            },
            _ if self.sealed.time_left().is_zero() => Now::Unseen,
            _ => match self.look_at(&entry.path) {
                Now::Nothing if entry.indexed.is_some() => Now::Indexed,
                now => now,
            },
        };
        let bytes = match now {
            Now::File { bytes, .. } => Some(bytes),
            Now::Indexed => facts.indexed_bytes,
            _ => None,
        };
        let why = withheld(
            &entry.path,
            entry.untracked,
            bytes.max(facts.original_bytes),
        )
        .or_else(|| unsure.filter(|_| entry.status == ChangeStatus::Added))
        .or_else(|| self.is_submodule(entry).then_some(SUBMODULE))
        .or_else(|| facts.is_filtered.then_some(FILTERED))
        .or_else(|| match now {
            Now::Unreadable => Some(UNREADABLE),
            Now::Indexed if facts.indexed_bytes.is_none() => Some(NOT_HELD),
            _ => None,
        });
        (why, now)
    }

    /// Whether `entry` is a submodule. Git gives no mode of one that is unmerged
    /// and that the base does not have.
    fn is_submodule(&self, entry: &Entry) -> bool {
        let has_no_mode = !entry.untracked && entry.original.is_none() && entry.mode.is_none();
        entry.is_submodule()
            || (has_no_mode
                && self
                    .sealed
                    .submodules()
                    .iter()
                    .any(|submodule| submodule.path == entry.path))
    }

    /// Why the names of `entry` alone keep it from being shown.
    fn refused_name(&mut self, entry: &Entry) -> Option<&'static str> {
        let previous = entry.previous_path.as_deref().or(entry.like.as_deref());
        if [Some(entry.path.as_str()), previous]
            .into_iter()
            .flatten()
            .any(|path| path.contains(char::REPLACEMENT_CHARACTER))
        {
            return Some(INEXACT_NAME);
        }
        match is_behind_link(&entry.path, &mut self.known) {
            Ok(false) => {}
            Ok(true) => return Some(BEHIND_LINK),
            // The time is over, and it is not looked at any more.
            Err(_) => return Some(UNREADABLE),
        }
        withheld(&entry.path, entry.untracked, None).or_else(|| withheld(previous?, false, None))
    }

    /// What stands at `path`, opened once and through no link.
    fn look_at(&mut self, path: &str) -> Now {
        match self.known.find(path) {
            Ok(Found::File { file, bytes }) => Now::File { file, bytes },
            Ok(Found::Link { target }) => Now::Link { target },
            Ok(Found::Gone) => Now::Nothing,
            Ok(Found::Directory { .. }) => Now::Unknown,
            Err(blocked) => {
                match blocked {
                    Blocked::Name => tracing::debug!("a name of a worktree is not looked at"),
                    Blocked::BehindLink { at } => {
                        tracing::debug!(at, "a file of a worktree is behind a link");
                    }
                    Blocked::NotAFile => tracing::debug!("a path of a worktree is no file"),
                    Blocked::Late => return Now::Unseen,
                    Blocked::Io(error) => {
                        tracing::debug!(%error, "a file of a worktree could not be opened");
                        return Now::Unreadable;
                    }
                }
                Now::Unknown
            }
        }
    }

    /// `entry` as a person sees it. `room` is what may still be read to count
    /// lines, and is used up here.
    fn listed(
        &mut self,
        entry: Entry,
        facts: &Facts,
        unsure: Option<&'static str>,
        room: &mut u64,
    ) -> ChangedFile {
        let (why, now) = self.describe(&entry, facts, unsure);
        let is_untracked_file = entry.untracked && entry.original.is_none();
        let counts = match (&why, now) {
            (Some(_), _) => entry.counts.filter(|counts| *counts == Counts::Binary),
            (None, Now::Unknown | Now::Unreadable) => None,
            // It went while it was looked at, and git counted what was there.
            (None, Now::Nothing) if entry.status != ChangeStatus::Deleted => None,
            (None, now) if is_untracked_file => counted(now, room),
            (None, _) => entry.counts,
        };
        let (insertions, deletions) = match counts {
            Some(Counts::Lines {
                insertions,
                deletions,
            }) => (Some(insertions), Some(deletions)),
            Some(Counts::Binary) | None => (None, None),
        };
        ChangedFile {
            path: entry.path,
            previous_path: entry.previous_path,
            status: entry.status,
            insertions,
            deletions,
            binary: counts == Some(Counts::Binary)
                && (is_untracked_file || !facts.is_called_binary),
            untracked: entry.untracked,
            withheld: why.map(str::to_owned),
        }
    }
}

/// One list of what git compared and what it does not know: the entries that git
/// has a record of first, then the others.
fn joined(compared: Vec<Entry>, mut untracked: BTreeSet<String>, moved: &Moved) -> Vec<Entry> {
    let new_path: HashMap<&str, &str> = moved
        .pairs
        .iter()
        .map(|(new, old)| (old.as_str(), new.as_str()))
        .collect();
    let mut entries: Vec<Entry> = compared
        .into_iter()
        .map(|mut entry| {
            if entry.status != ChangeStatus::Deleted {
                return entry;
            }
            if untracked.contains(&entry.path) {
                // It left the index and not the disk.
                untracked.remove(&entry.path);
                entry.status = ChangeStatus::Modified;
            } else if let Some(&new) = new_path.get(entry.path.as_str()) {
                untracked.remove(new);
                entry.previous_path = Some(std::mem::replace(&mut entry.path, new.to_owned()));
                entry.status = ChangeStatus::Renamed;
            } else {
                return entry;
            }
            entry.untracked = true;
            entry.counts = None;
            entry
        })
        .collect();
    entries.extend(untracked.into_iter().map(|path| {
        let like = moved.like.get(&path).cloned();
        Entry::untracked(path, like)
    }));
    entries
}

/// The new side of `entry`, made of what stood there when it was opened; `None`
/// when nothing did. The mode is git's. Of a file that git does not know it is
/// what the file's own bit says, if that is `trusted`.
fn after(entry: &Entry, now: Now, trusted: bool) -> Result<Option<After>, AppError> {
    let known = entry.original.as_ref().map(|original| &original.mode);
    let known = known.filter(|mode| mode.starts_with("100"));
    match now {
        Now::File { mut file, .. } => {
            let Some(text) = read_at_most(&mut file, MAX_STAGED_FILE_BYTES)? else {
                // It grew after it was opened.
                let bytes = Some(MAX_STAGED_FILE_BYTES + 1);
                let why = withheld(&entry.path, entry.untracked, bytes);
                return Err(why.map_or_else(|| said(NO_FILE), not_shown));
            };
            let own = trusted.then(|| own_mode(&file)).flatten();
            let mode = entry.mode.as_deref().or(own);
            let mode = mode.or(known.map(String::as_str)).unwrap_or(PLAIN);
            Ok(Some(After {
                mode: mode.to_owned(),
                text: Text::Read(text),
            }))
        }
        Now::Link { target } => Ok(Some(After {
            mode: LINK.to_owned(),
            // As git keeps it.
            text: Text::Read(if cfg!(windows) {
                target.replace('\\', "/").into_bytes()
            } else {
                target.into_bytes()
            }),
        })),
        Now::Indexed => {
            let stored = entry.mode.clone().zip(entry.indexed.clone());
            Ok(stored.map(|(mode, oid)| After {
                mode,
                text: Text::Stored(oid),
            }))
        }
        Now::Nothing => Ok(None),
        Now::Unknown => Err(said(NO_FILE)),
        Now::Unreadable => Err(not_shown(UNREADABLE)),
        Now::Unseen => Err(AppError::GitTimeout {
            command: "diff".to_owned(),
            timeout: SCAN_TIMEOUT,
        }),
    }
}

/// The mode of git's that `file` has by itself; `None` where a file has no
/// executable bit.
fn own_mode(file: &File) -> Option<&'static str> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = file.metadata().ok()?.permissions().mode();
        // The owner's bit, as for git.
        Some(if mode & 0o100 == 0 { PLAIN } else { EXECUTABLE })
    }
    #[cfg(windows)]
    {
        let _ = file;
        None
    }
}

/// The lines of a patch that are shown: whole ones, and at most `max_lines`.
fn shown(patch: &[u8], cut: bool, max_lines: usize) -> FileDiff {
    let ends = || (1..=patch.len()).filter(|&end| patch[end - 1] == b'\n');
    let whole = if cut {
        ends().next_back().unwrap_or(0)
    } else {
        patch.len()
    };
    let end = ends()
        .take(max_lines)
        .last()
        .map_or(0, |end| end.min(whole));
    FileDiff {
        patch: String::from_utf8_lossy(&patch[..end]).into_owned(),
        truncated: cut || end < whole,
    }
}

/// The lines of an untracked file, all of them new. `None` when it is too long
/// for `room`, and then nothing after it is counted either.
fn counted(now: Now, room: &mut u64) -> Option<Counts> {
    let text = match now {
        Now::File { mut file, bytes } => {
            let Some(left) = room.checked_sub(bytes) else {
                *room = 0;
                return None;
            };
            *room = left;
            read_at_most(&mut file, bytes).ok()??
        }
        Now::Link { target } => target.into_bytes(),
        Now::Nothing | Now::Indexed | Now::Unknown | Now::Unreadable | Now::Unseen => return None,
    };
    if has_nul(&text) {
        return Some(Counts::Binary);
    }
    let ended = text.iter().filter(|&&byte| byte == b'\n').count();
    let unended = !text.is_empty() && !text.ends_with(b"\n");
    Some(Counts::Lines {
        insertions: ended as u64 + u64::from(unended),
        deletions: 0,
    })
}

/// Whether git takes a file that begins with `text` for binary.
fn has_nul(text: &[u8]) -> bool {
    text.iter().take(LOOKED_AT_FOR_NUL).any(|&byte| byte == 0)
}

/// A path that is gone, that Ship refuses by its name, and that `untracked`
/// does not have: what was in it may be anywhere now.
fn is_lost_credential(entry: &Entry, untracked: &BTreeSet<String>) -> bool {
    entry.status == ChangeStatus::Deleted
        && withheld(&entry.path, false, None).is_some()
        && !untracked.contains(&entry.path)
}

/// Reads the output of `git diff --raw --numstat -z --no-abbrev`: all records,
/// `:<mode> <mode> <oid> <oid> <status> NUL <path> NUL`, with a second path for a
/// rename, and then all counts, `<ins> TAB <del> TAB <path> NUL`, or
/// `<ins> TAB <del> TAB NUL <old> NUL <new> NUL` for a rename.
///
/// Of an output that was `cut`, the record that it was cut in is left out. In a
/// whole one, a record that cannot be read is an error.
fn parse_listing(output: &[u8], cut: bool) -> Result<Vec<Entry>, AppError> {
    if !cut && !output.is_empty() && !output.ends_with(b"\0") {
        return Err(no_record());
    }
    let mut entries: Vec<Entry> = Vec::new();
    // By the bytes of the path: two names may be the same once they are decoded.
    let mut index_of: HashMap<&[u8], usize> = HashMap::new();
    let mut fields = ended_by_nul(output);
    while let Some(record) = fields.next() {
        let read = if let Some(record) = record.strip_prefix(b":") {
            parse_record(record, &mut fields).map(|(path, entry)| {
                // An unmerged path has a record of its own before its others.
                if let Some(&index) = index_of.get(path) {
                    entries[index] = entry;
                } else {
                    index_of.insert(path, entries.len());
                    entries.push(entry);
                }
            })
        } else {
            parse_counts(record, &mut fields).map(|(path, counts)| {
                if let Some(&index) = index_of.get(path) {
                    entries[index].counts = Some(counts);
                }
            })
        };
        match read {
            Some(()) => {}
            None if cut => break,
            None => return Err(no_record()),
        }
    }
    Ok(entries)
}

fn parse_record<'out>(
    record: &[u8],
    fields: &mut impl Iterator<Item = &'out [u8]>,
) -> Option<(&'out [u8], Entry)> {
    let mut words = str::from_utf8(record).ok()?.split(' ');
    let [old_mode, mode, oid, indexed, status] = std::array::from_fn(|_| words.next());
    let (old_mode, mode, oid, status) = (old_mode?, mode?, oid?, status?);
    // A mode or an id of zeros only is none.
    let exists = |digits: &&str| digits.contains(|digit| digit != '0');
    let first = fields.next()?;
    let (previous, path, status) = match status.as_bytes().first()? {
        b'R' => (Some(first), fields.next()?, ChangeStatus::Renamed),
        b'A' => (None, first, ChangeStatus::Added),
        b'D' => (None, first, ChangeStatus::Deleted),
        // Unmerged, and the base has none.
        b'U' if !exists(&old_mode) => (None, first, ChangeStatus::Added),
        _ => (None, first, ChangeStatus::Modified),
    };
    let text = |path| String::from_utf8_lossy(path).into_owned();
    let entry = Entry {
        path: text(path),
        previous_path: previous.map(text),
        like: None,
        status,
        untracked: false,
        original: Some(old_mode).filter(exists).map(|mode| Original {
            mode: mode.to_owned(),
            oid: oid.to_owned(),
        }),
        mode: Some(mode).filter(exists).map(str::to_owned),
        indexed: indexed.filter(exists).map(str::to_owned),
        counts: None,
    };
    Some((path, entry))
}

fn parse_counts<'out>(
    record: &'out [u8],
    fields: &mut impl Iterator<Item = &'out [u8]>,
) -> Option<(&'out [u8], Counts)> {
    let mut parts = record.splitn(3, |&byte| byte == b'\t');
    let (insertions, deletions, mut path) = (parts.next()?, parts.next()?, parts.next()?);
    if path.is_empty() {
        fields.next()?;
        path = fields.next()?;
    }
    let number = |field| str::from_utf8(field).ok()?.parse().ok();
    let counts = if (insertions, deletions) == (b"-", b"-") {
        Counts::Binary
    } else {
        Counts::Lines {
            insertions: number(insertions)?,
            deletions: number(deletions)?,
        }
    };
    Some((path, counts))
}

/// The parts of `output` that have their NUL. What comes after the last one was
/// cut off.
fn ended_by_nul(output: &[u8]) -> impl Iterator<Item = &[u8]> {
    output
        .split_inclusive(|&byte| byte == 0)
        .filter_map(|part| part.strip_suffix(b"\0"))
}

fn nul_ended(paths: &[&str]) -> Vec<u8> {
    paths
        .iter()
        .flat_map(|path| path.bytes().chain([0]))
        .collect()
}

/// `ran`, or the error that git's failure is.
fn succeeded(args: &[&str], ran: Bounded) -> Result<Bounded, AppError> {
    if has_failed(&ran) {
        Err(failure(&subcommand(args), &ran.output))
    } else {
        Ok(ran)
    }
}

/// Whether git failed by itself: one that was stopped did not.
fn has_failed(ran: &Bounded) -> bool {
    !ran.cut && !ran.output.success()
}

fn no_record() -> AppError {
    AppError::Git("unexpected `git diff --raw` record".to_owned())
}

fn failure(command: &str, output: &GitOutput) -> AppError {
    if output.raw_stderr().lines().any(names_unread_object) {
        said(NOT_HERE)
    } else {
        refused(command, output)
    }
}

/// `fatal: unable to read <oid>`, `fatal: unable to read tree (<oid>)`, and
/// `error: Could not read <oid>`: what git says when the object is in none of its
/// directories.
fn names_unread_object(line: &str) -> bool {
    ["fatal: unable to read ", "error: Could not read "]
        .iter()
        .find_map(|says| line.strip_prefix(says))
        .is_some_and(|rest| {
            let name = rest.strip_prefix("tree ").unwrap_or(rest);
            is_object_id(name.trim_matches(['(', ')']))
        })
}

/// Whether git says that it could not list a directory. It succeeds all the same.
fn names_unread_directory(line: &str) -> bool {
    line.starts_with("warning: could not open directory '")
}

/// Whether a directory above `rel` is a link, also when a short name leads to it.
/// Fails only when the time of the read is over.
fn is_behind_link(rel: &str, known: &mut Known) -> io::Result<bool> {
    Ok(matches!(
        known.way(rel.as_bytes())?,
        Way::BehindLink(_) | Way::ShortName { link: Some(_) }
    ))
}

fn is_object_id(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// The id of the empty blob in the repository of `commit`. Git knows it without
/// having it.
fn empty_blob(commit: &str) -> &'static str {
    if commit.len() == 64 {
        "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"
    } else {
        "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    }
}

fn is_absent(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

fn said(sentence: &str) -> AppError {
    AppError::ThreadRead(sentence.to_owned())
}

fn unanswered() -> AppError {
    AppError::Git("`git check-attr` did not answer for every path".to_owned())
}

fn not_shown(why: &str) -> AppError {
    AppError::ThreadRead(format!("Not Shown: {why}."))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::SystemTime;

    use super::*;
    use crate::git::cli::{self, args_in};
    use crate::git::sealed::{NOT_A_WORKTREE, TOO_MANY};
    use crate::git::test_support::{
        TempRepo, arm, bytes_below, git_in, link_dir, oid_bytes, put_pack, write_file,
    };

    struct Thread {
        repo: TempRepo,
        wt: PathBuf,
        base: String,
    }

    /// A worktree that began at a commit with `files`.
    fn thread(tag: &str, files: &[(&str, &str)]) -> Thread {
        let repo = TempRepo::new(tag);
        for (name, text) in files {
            repo.write(name, text);
            repo.git(&["add", name]);
        }
        repo.git(&["commit", "--allow-empty", "-m", "base"]);
        let wt = repo.add_worktree("wt", "swarm/thread");
        let base = git_in(&wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        Thread { repo, wt, base }
    }

    impl Thread {
        fn write(&self, name: &str, text: &str) {
            write_file(&self.wt, name, text);
        }
        fn commit(&self) {
            git_in(&self.wt, &["add", "-A"]);
            git_in(&self.wt, &["commit", "-m", "work"]);
        }
        fn read(&self) -> WorkerChanges {
            changes(&self.wt, &self.base).unwrap()
        }
        /// `status path +ins -del`, `?` for what is not counted, then the reason.
        fn lines(&self) -> Vec<String> {
            self.read().files.iter().map(line).collect()
        }
    }

    fn line(file: &ChangedFile) -> String {
        let count = |n: Option<u64>| n.map_or("?".to_owned(), |n| n.to_string());
        let from = file
            .previous_path
            .as_ref()
            .map_or(String::new(), |from| format!("{from} -> "));
        let why = file
            .withheld
            .as_ref()
            .map_or(String::new(), |why| format!(" ({why})"));
        format!(
            "{:?} {from}{} +{} -{}{why}",
            file.status,
            file.path,
            count(file.insertions),
            count(file.deletions)
        )
    }

    const TEN: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

    #[test]
    fn test_changes_holds_committed_uncommitted_and_untracked_together() {
        let t = thread(
            "changes",
            &[
                ("a.txt", "one\ntwo\n"),
                ("gone.txt", "x\n"),
                ("old.txt", TEN),
                ("bin", "\0\u{1}"),
            ],
        );
        t.write("a.txt", "one\n2\nthree\n");
        t.write("committed.txt", "new\n");
        std::fs::rename(t.wt.join("old.txt"), t.wt.join("new.txt")).unwrap();
        std::fs::remove_file(t.wt.join("gone.txt")).unwrap();
        t.commit();
        t.write("a.txt", "one\n2\nthree\nfour\n");
        t.write("bin", "\0\u{2}");
        t.write("dir/untracked.txt", "u\nno newline");
        t.write(".gitignore", "*.tmp\n");
        t.write("ignored.tmp", "x");
        assert_eq!(
            t.lines(),
            [
                "Added .gitignore +1 -0",
                "Modified a.txt +3 -1",
                "Modified bin +? -?",
                "Added committed.txt +1 -0",
                "Added dir/untracked.txt +2 -0",
                "Deleted gone.txt +0 -1",
                "Renamed old.txt -> new.txt +0 -0",
            ]
        );
        let read = t.read();
        assert_eq!(read.base_commit, t.base);
        assert_eq!(
            read.head_commit.unwrap(),
            git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed()
        );
        assert!(!read.truncated);
        let one = |path: &str| read.files.iter().find(|file| file.path == path).unwrap();
        assert!(one("bin").binary && !one("a.txt").binary);
        assert!(one("dir/untracked.txt").untracked && !one("committed.txt").untracked);
    }

    #[test]
    fn test_only_untracked_files_and_then_nothing_at_all() {
        let t = thread("untracked", &[("a.txt", "one\n")]);
        t.write("a.txt", "one\n");
        assert_eq!(
            t.lines(),
            Vec::<String>::new(),
            "written again with the same text is no change"
        );
        t.write("b.txt", "");
        assert_eq!(t.lines(), ["Added b.txt +0 -0"]);
    }

    #[test]
    fn test_changes_runs_nothing_and_writes_nothing_in_a_hostile_repository() {
        let t = thread("hostile", &[("a.txt", "one\n"), ("b.lfs", "one\n")]);
        let marker = arm(&t.repo, &t.wt);
        t.write("a.txt", "control\n");
        cli::run(&args_in(&t.wt, &["diff", &t.base]), SCAN_TIMEOUT).unwrap();
        assert!(marker.exists(), "the traps are armed");
        std::fs::remove_file(&marker).unwrap();
        t.write("a.txt", "two\n");
        t.write("b.lfs", "two\n");
        let before = bytes_below(t.repo.base());
        assert_eq!(
            t.lines(),
            [
                "Added .gitattributes +2 -0",
                "Modified a.txt +1 -1",
                "Modified b.lfs +? -? (Kept By A Git Filter, Which Is Not Run Here)",
            ]
        );
        assert!(
            !marker.exists(),
            "{}",
            std::fs::read_to_string(&marker).unwrap_or_default()
        );
        assert_eq!(bytes_below(t.repo.base()), before);
    }

    #[test]
    fn test_a_denied_file_is_named_and_withheld_whichever_side_is_denied() {
        let t = thread(
            "denied",
            &[
                (".env", "KEY=1\n"),
                ("id_rsa", TEN),
                ("plain.txt", &format!("{TEN}11\n")),
                ("server.pem", "x\n"),
            ],
        );
        t.write(".env", "KEY=2\n");
        std::fs::rename(t.wt.join("id_rsa"), t.wt.join("notes.txt")).unwrap();
        std::fs::rename(t.wt.join("plain.txt"), t.wt.join("secret.txt")).unwrap();
        std::fs::remove_file(t.wt.join("server.pem")).unwrap();
        t.commit();
        t.write("deploy.key", "k\n");
        t.write("big.bin", &"x".repeat(5 * 1024 * 1024 + 1));
        t.write(".claude/settings.json", "{}\n");
        let why = "(Looks Like A Credential)";
        assert_eq!(
            t.lines(),
            [
                "Added .claude/settings.json +? -? (Swarm Configuration File)".to_owned(),
                format!("Modified .env +? -? {why}"),
                "Added big.bin +? -? (Larger Than 5 MB)".to_owned(),
                format!("Added deploy.key +? -? {why}"),
                format!("Renamed id_rsa -> notes.txt +? -? {why}"),
                format!("Renamed plain.txt -> secret.txt +? -? {why}"),
                format!("Deleted server.pem +? -? {why}"),
            ]
        );
    }

    /// `mv` and nothing else: the index does not know the new names.
    #[test]
    fn test_a_credential_that_was_moved_and_not_committed_is_withheld_under_its_new_name() {
        let t = thread(
            "moved",
            &[("id_rsa", TEN), (".env", "KEY=1\n"), ("plain.txt", "p\n")],
        );
        for (old, new) in [
            ("id_rsa", "notes.txt"),
            (".env", "config.txt"),
            ("plain.txt", "other.txt"),
        ] {
            std::fs::rename(t.wt.join(old), t.wt.join(new)).unwrap();
        }
        t.write("notes.txt", &format!("{TEN}11\n"));
        assert_eq!(
            t.lines(),
            [
                "Renamed .env -> config.txt +? -? (Looks Like A Credential)",
                "Renamed id_rsa -> notes.txt +? -? (Looks Like A Credential)",
                "Added other.txt +1 -0",
                "Deleted plain.txt +0 -1",
            ]
        );
        assert!(t.read().files[..3].iter().all(|file| file.untracked));
    }

    /// Past git's limit an edited rename is a deletion and an addition.
    #[test]
    fn test_no_added_file_is_shown_when_one_could_be_a_renamed_credential() {
        let t = thread(
            "unsure",
            &[("id_rsa", TEN), ("a.txt", "aaaa\n"), ("b.txt", "bbbb\n")],
        );
        for name in ["id_rsa", "a.txt", "b.txt"] {
            std::fs::remove_file(t.wt.join(name)).unwrap();
        }
        for n in ["1", "2", "3"] {
            t.write(&format!("new{n}.txt"), &format!("{}\n", n.repeat(4)));
        }
        t.write("notes.txt", &format!("{TEN}11\n"));
        let read = |renames| -> Vec<String> {
            let caps = Caps { renames, ..CAPS };
            changes_within(&t.wt, &t.base, caps)
                .unwrap()
                .files
                .iter()
                .map(line)
                .collect()
        };
        let why = "(Too Many Files Changed To Rule Out A Renamed Credential)";
        for state in ["untracked", "committed"] {
            if state == "committed" {
                t.commit();
            }
            assert_eq!(
                read(1),
                [
                    "Deleted a.txt +0 -1".to_owned(),
                    "Deleted b.txt +0 -1".to_owned(),
                    "Deleted id_rsa +? -? (Looks Like A Credential)".to_owned(),
                    format!("Added new1.txt +? -? {why}"),
                    format!("Added new2.txt +? -? {why}"),
                    format!("Added new3.txt +? -? {why}"),
                    format!("Added notes.txt +? -? {why}"),
                ],
                "{state}"
            );
            let sure = read(1000);
            assert!(
                sure.contains(&"Added new1.txt +1 -0".to_owned()),
                "{state}: {sure:?}"
            );
            assert_eq!(
                sure.last().unwrap(),
                "Renamed id_rsa -> notes.txt +? -? (Looks Like A Credential)",
                "{state}"
            );
        }
    }

    /// Git may need the whole time to compare every file that is gone with every
    /// new one. Then there is a list all the same.
    #[test]
    fn test_a_comparison_that_takes_too_long_gives_way_to_a_cheaper_one() {
        let files = [("a.txt", "one\n"), ("id_rsa", TEN), ("same.txt", "s\ns\n")];
        let t = thread("slow", &files);
        t.write("a.txt", "two\n");
        t.write("notes.txt", &format!("{TEN}11\n"));
        std::fs::rename(t.wt.join("same.txt"), t.wt.join("moved.txt")).unwrap();
        std::fs::remove_file(t.wt.join("id_rsa")).unwrap();
        t.commit();
        let compared = Duration::ZERO;
        let read = changes_within(&t.wt, &t.base, Caps { compared, ..CAPS }).unwrap();
        let why = "(Too Many Files Changed To Rule Out A Renamed Credential)";
        assert_eq!(
            read.files.iter().map(line).collect::<Vec<_>>(),
            [
                "Modified a.txt +? -?".to_owned(),
                "Deleted id_rsa +? -? (Looks Like A Credential)".to_owned(),
                format!("Added moved.txt +? -? {why}"),
                format!("Added notes.txt +? -? {why}"),
                "Deleted same.txt +? -?".to_owned(),
            ]
        );
        assert!(!read.truncated);
    }

    /// Git walks into both without an end. What it knows of the tracked files still comes.
    #[cfg(windows)]
    #[test]
    fn test_junctions_in_a_circle_leave_the_tracked_files_and_a_cut_list() {
        let t = thread("circle", &[("a.txt", "one\n")]);
        t.write("a.txt", "two\n");
        t.write("d/f", "x\n");
        for link in ["d/s1", "d/s2"] {
            link_dir(&t.wt.join("d"), &t.wt.join(link));
        }
        let caps = Caps {
            untracked: Duration::from_secs(1),
            ..CAPS
        };
        let read = changes_within(&t.wt, &t.base, caps).unwrap();
        assert_eq!(
            read.files.iter().map(line).collect::<Vec<_>>(),
            ["Modified a.txt +1 -1"]
        );
        assert!(read.truncated);
    }

    #[test]
    fn test_names_come_through_as_they_are() {
        let mut names = vec!["--output=x", "a b.txt", "[x].txt", "it's.txt", "é.txt"];
        if cfg!(unix) {
            names.extend(["co:lon", "line\nbreak", "ta\tb", "quo\"te"]);
        }
        let t = thread("names", &[]);
        for name in &names {
            t.write(name, "x\n");
        }
        let listed = |t: &Thread| {
            t.read()
                .files
                .into_iter()
                .map(|file| file.path)
                .collect::<Vec<_>>()
        };
        names.sort_unstable();
        assert_eq!(listed(&t), names, "untracked");
        t.commit();
        assert_eq!(listed(&t), names, "committed");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn test_a_name_that_is_not_utf8_is_listed_and_not_opened() {
        use std::os::unix::ffi::OsStrExt;
        let t = thread("raw-name", &[]);
        std::fs::write(
            t.wt.join(std::ffi::OsStr::from_bytes(b"caf\xe9.txt")),
            "x\n",
        )
        .unwrap();
        assert_eq!(
            t.lines(),
            ["Added caf\u{FFFD}.txt +? -? (Its Name Cannot Be Shown Exactly)"]
        );
    }

    #[test]
    fn test_a_linked_directory_is_one_entry_and_nothing_behind_it_is_named() {
        let t = thread("linked", &[("dir/in.txt", "in\n")]);
        let out = t.repo.base().join("out");
        write_file(&out, "in.txt", "other\n");
        write_file(&out, "deep/s.txt", "outside\n");
        link_dir(&out, &t.wt.join("away"));
        std::fs::remove_dir_all(t.wt.join("dir")).unwrap();
        link_dir(&out, &t.wt.join("dir"));
        let lines = t.lines();
        assert!(
            lines
                .iter()
                .all(|line| !line.contains("deep") && !line.contains("s.txt")),
            "{lines:?}"
        );
        assert!(
            lines.iter().any(|line| line.starts_with("Added away ")),
            "{lines:?}"
        );
        let tracked = lines.iter().find(|line| line.contains("dir/in.txt"));
        assert!(
            tracked.is_some_and(|line| line.ends_with("(Behind A Link, Which Is Not Followed)")),
            "{lines:?}"
        );
    }

    /// Git looks behind a link for the attributes of what was in the directory
    /// that it replaced, to count its lines and to find a rename. Behind this one
    /// is a pipe, at which it would wait for ever; on Windows it could be another
    /// machine.
    #[cfg(unix)]
    #[test]
    fn test_git_is_not_led_behind_a_link() {
        for state in ["uncommitted", "committed"] {
            let t = thread("behind", &[("d/f.txt", TEN), ("d/e/g.txt", "g\n")]);
            let out = t.repo.base().join("out");
            write_file(&out, "f.txt", TEN);
            std::fs::remove_dir_all(t.wt.join("d")).unwrap();
            link_dir(&out, &t.wt.join("d"));
            t.write("new.txt", &format!("{TEN}11\n"));
            if state == "committed" {
                t.commit();
            }
            let made = std::process::Command::new("mkfifo")
                .arg(out.join(".gitattributes"))
                .status();
            assert!(made.unwrap().success());
            let bounds = cli::Bounds {
                env: cli::Env::Also(&[]),
                stdin: None,
                max_stdout: 1000,
                timeout: Duration::from_secs(2),
            };
            let plain = args_in(&t.wt, &["diff", "--numstat", &t.base]);
            assert!(
                matches!(
                    cli::run_bounded(&plain, &bounds),
                    Err(AppError::GitTimeout { .. })
                ),
                "the control: git waits, {state}"
            );

            let why = "Behind A Link, Which Is Not Followed";
            let lines = [
                "Added d +1 -0".to_owned(),
                format!("Deleted d/e/g.txt +? -? ({why})"),
                format!("Deleted d/f.txt +? -? ({why})"),
                "Added new.txt +11 -0".to_owned(),
            ];
            assert_eq!(t.lines(), lines, "{state}");
            assert_eq!(t.refusal("d/f.txt"), format!("Not Shown: {why}."));
            assert_eq!(body(&t.patch("new.txt")).len(), 11, "{state}");
        }
    }

    /// What is behind the link is not compared, so nobody can say that a new file
    /// is not the credential that was there.
    #[test]
    fn test_a_credential_that_a_link_took_the_place_of_may_be_any_new_file() {
        let t = thread("lost-behind", &[("d/id_rsa", TEN), ("a.txt", "one\n")]);
        std::fs::rename(t.wt.join("d"), t.repo.base().join("out")).unwrap();
        link_dir(&t.repo.base().join("out"), &t.wt.join("d"));
        t.write("notes.txt", TEN);
        t.write("a.txt", "two\n");
        let why = "Could Be A Credential From Behind A Link";
        let lines = t.lines();
        assert!(
            lines.contains(&format!("Added notes.txt +? -? ({why})")),
            "{lines:?}"
        );
        assert!(lines.contains(&"Modified a.txt +1 -1".to_owned()));
        assert_eq!(t.refusal("notes.txt"), format!("Not Shown: {why}."));
    }

    /// Whether this user may read everything, which a test of what cannot be read
    /// needs to be otherwise.
    #[cfg(unix)]
    fn may_read_everything(dir: &Path) -> bool {
        write_file(dir, "locked", "x\n");
        let locked = dir.join("locked");
        allow(&locked, 0o000);
        let may = File::open(&locked).is_ok();
        std::fs::remove_file(locked).unwrap();
        if may {
            println!("skipped: root reads what nobody may read");
        }
        may
    }

    #[cfg(unix)]
    fn allow(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    /// Git only warns of a directory that it may not read, and calls its tracked
    /// files deleted.
    #[cfg(unix)]
    #[test]
    fn test_a_directory_that_cannot_be_read_is_no_empty_list_and_no_deletion() {
        let t = thread("unreadable", &[("d/f.txt", "one\n"), ("a.txt", "one\n")]);
        if may_read_everything(t.repo.base()) {
            return;
        }
        let why = "It Could Not Be Read";
        t.write("pgdata/x", "new\n");
        assert_eq!(t.lines(), ["Added pgdata/x +1 -0"]);
        // Neither, not even its list, and the list but no file.
        for mode in [0o000, 0o311, 0o444] {
            allow(&t.wt.join("pgdata"), mode);
            let read = t.read();
            let lines: Vec<String> = read.files.iter().map(line).collect();
            allow(&t.wt.join("pgdata"), 0o755);
            // With its list, every name in it is known.
            assert_eq!(read.truncated, mode != 0o444, "{mode:o}");
            let listed = format!("Added pgdata/x +? -? ({why})");
            assert_eq!(lines, [listed][usize::from(mode != 0o444)..], "{mode:o}");
        }
        allow(&t.wt.join("pgdata"), 0o000);
        assert_eq!(t.refusal("pgdata/x"), NOT_FOUND);
        allow(&t.wt.join("pgdata"), 0o755);

        allow(&t.wt, 0o311);
        let read = t.read();
        allow(&t.wt, 0o755);
        assert!(read.files.is_empty() && read.truncated, "{read:?}");
        std::fs::remove_dir_all(t.wt.join("pgdata")).unwrap();

        // Git says nothing of `new.txt`, which is not at the base.
        t.write("d/new.txt", "new\n");
        git_in(&t.wt, &["add", "."]);
        for mode in [0o000, 0o444] {
            allow(&t.wt.join("d"), mode);
            let read = t.read();
            let refusal = t.refusal("d/f.txt");
            allow(&t.wt.join("d"), 0o755);
            assert_eq!(read.truncated, mode == 0o000, "{mode:o}");
            assert_eq!(
                read.files.iter().map(line).collect::<Vec<_>>(),
                [
                    format!("Deleted d/f.txt +? -? ({why})"),
                    format!("Added d/new.txt +? -? ({why})")
                ],
                "{mode:o}"
            );
            assert_eq!(refusal, format!("Not Shown: {why}."), "{mode:o}");
        }

        t.write("locked.txt", "x\n");
        allow(&t.wt.join("locked.txt"), 0o000);
        assert_eq!(
            t.lines(),
            [
                "Added d/new.txt +1 -0".to_owned(),
                format!("Added locked.txt +? -? ({why})")
            ]
        );
        assert_eq!(t.refusal("locked.txt"), format!("Not Shown: {why}."));
        assert!(!t.read().truncated, "a file that is listed is not missing");
    }

    /// Whether a name may be read by nobody, not even by its owner, while `f`
    /// runs; `false`, with the reason printed, when this user reads it anyway.
    fn while_locked(path: &Path, f: impl FnOnce()) -> bool {
        #[cfg(unix)]
        let lock = |on: bool| {
            use std::os::unix::fs::PermissionsExt;
            let mode = match (on, path.is_dir()) {
                (true, _) => 0o000,
                (false, true) => 0o755,
                (false, false) => 0o644,
            };
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        #[cfg(windows)]
        let lock = |on: bool| {
            let user = std::env::var("USERNAME").unwrap();
            let how = if on {
                ["/deny".to_owned(), format!("{user}:(RD,WD,REA,X)")]
            } else {
                ["/remove:d".to_owned(), user]
            };
            let ran = std::process::Command::new("icacls")
                .arg(path)
                .args(how)
                .output();
            assert!(ran.unwrap().status.success());
        };
        lock(true);
        let is_locked = if path.is_dir() {
            std::fs::read_dir(path).is_err()
        } else {
            File::open(path).is_err()
        };
        if is_locked {
            f();
        } else {
            println!("skipped: this user reads what nobody may read");
        }
        lock(false);
        is_locked
    }

    /// Git gives up over one file that it may not read, and the others are still
    /// as they are.
    #[test]
    fn test_one_file_that_cannot_be_read_does_not_empty_the_list() {
        let files = [("a.txt", "one\n"), ("b.txt", "one\n"), ("old.txt", TEN)];
        let t = thread("locked", &files);
        std::fs::rename(t.wt.join("old.txt"), t.wt.join("new.txt")).unwrap();
        t.write("staged.txt", "one\n");
        git_in(&t.wt, &["add", "-A"]);
        for name in ["a.txt", "b.txt", "staged.txt"] {
            t.write(name, "two\nthree\n");
        }
        t.write("untracked.txt", "x\n");
        let why = "(It Could Not Be Read)";
        while_locked(&t.wt.join("a.txt"), || {
            while_locked(&t.wt.join("staged.txt"), || {
                let read = t.read();
                assert_eq!(
                    read.files.iter().map(line).collect::<Vec<_>>(),
                    [
                        format!("Modified a.txt +? -? {why}"),
                        "Modified b.txt +2 -1".to_owned(),
                        "Renamed old.txt -> new.txt +0 -0".to_owned(),
                        format!("Added staged.txt +? -? {why}"),
                        "Added untracked.txt +1 -0".to_owned(),
                    ]
                );
                assert!(!read.truncated);
                assert_eq!(t.refusal("a.txt"), "Not Shown: It Could Not Be Read.");
                assert_eq!(body(&t.patch("b.txt")), ["-one", "+two", "+three"]);
            });
        });
    }

    /// Neither a file that was only announced (`git add -N`) nor one that both
    /// sides of a merge made is in what git says of the index and the base.
    #[test]
    fn test_no_new_file_that_cannot_be_read_goes_missing() {
        let t = thread("locked-new", &[("a.txt", "one\n"), ("c.txt", "one\n")]);
        t.repo.write("both.txt", "theirs\n");
        t.repo.write("d/both.txt", "theirs\n");
        t.repo.write("c.txt", "theirs\n");
        t.repo.git(&["add", "-A"]);
        t.repo.git(&["commit", "-m", "theirs"]);
        for name in ["both.txt", "c.txt", "d/both.txt"] {
            t.write(name, "ours\n");
        }
        t.commit();
        let merged = cli::run(&args_in(&t.wt, &["merge", "main"]), SCAN_TIMEOUT).unwrap();
        assert!(!merged.success(), "the control");
        t.write("d/later.txt", "later\n");
        t.write("later.txt", "later\n");
        git_in(&t.wt, &["add", "-N", "later.txt", "d"]);
        let names = [
            "both.txt",
            "c.txt",
            "d/both.txt",
            "d/later.txt",
            "later.txt",
        ];
        let why = "(It Could Not Be Read)";
        for locked in ["both.txt", "c.txt", "later.txt", "d"] {
            while_locked(&t.wt.join(locked), || {
                let lines = t.lines();
                assert_eq!(lines.len(), names.len(), "{locked}: {lines:?}");
                for (line, name) in lines.iter().zip(names) {
                    assert!(line.contains(&format!(" {name} ")), "{locked}: {lines:?}");
                    let is_unread = name.starts_with(locked);
                    assert_eq!(line.ends_with(why), is_unread, "{locked}: {lines:?}");
                    if is_unread {
                        assert_eq!(t.refusal(name), format!("Not Shown: {UNREADABLE}."));
                    }
                }
            });
        }
        // Also when it can be read again before git is asked the second time.
        let mut read = ThreadRead::open(&t.wt, &t.base, CAPS).unwrap();
        while_locked(&t.wt.join("later.txt"), || {
            read.compare(true).unwrap();
            assert!(read.unread.contains_key("later.txt"));
        });
        let entries = read.compare(true).unwrap().entries;
        let paths: BTreeSet<&str> = entries.iter().map(|entry| &*entry.path).collect();
        assert!(paths.into_iter().eq(names));
    }

    /// Git takes a file for deleted that it cannot look at, and pairs it with a
    /// new one that is like it.
    #[test]
    fn test_what_cannot_be_read_is_not_the_old_name_of_a_new_file() {
        let files = [("d/f.txt", TEN), ("s/id_rsa", "a\nb\nc\nd\ne\nf\n")];
        let t = thread("locked-source", &files);
        t.write("copy.txt", TEN);
        t.write("key.txt", "a\nb\nc\nd\ne\nf\n");
        let why = "(It Could Not Be Read)";
        for state in ["staged", "untracked"] {
            if state == "staged" {
                git_in(&t.wt, &["add", "copy.txt", "key.txt"]);
            } else {
                git_in(&t.wt, &["rm", "--cached", "copy.txt", "key.txt"]);
            }
            while_locked(&t.wt.join("d"), || {
                while_locked(&t.wt.join("s"), || {
                    let lines = t.lines();
                    assert!(
                        lines.contains(&format!("Deleted d/f.txt +? -? {why}")),
                        "{state}: {lines:?}"
                    );
                    assert!(
                        !lines.iter().any(|line| line.contains(" -> ")),
                        "{state}: {lines:?}"
                    );
                    assert!(
                        lines.iter().any(|line| line.starts_with("Added copy.txt ")),
                        "{state}: {lines:?}"
                    );
                    // Nobody knows that this is not the credential.
                    let key = lines.iter().find(|line| line.contains("key.txt"));
                    assert!(
                        key.is_some_and(|line| line.starts_with("Added ") && line.ends_with(')')),
                        "{state}: {lines:?}"
                    );
                    assert!(t.refusal("key.txt").starts_with("Not Shown: "), "{state}");
                });
            });
        }
    }

    /// The name of a directory need not be text, and git follows a link in its
    /// place all the same: behind this one is a pipe, at which it waits for ever.
    #[cfg(target_os = "linux")]
    #[test]
    fn test_git_is_not_led_behind_a_link_whose_name_is_not_utf8() {
        use std::os::unix::ffi::OsStrExt;
        let name = std::ffi::OsStr::from_bytes(b"d\xff");
        let mut t = thread("raw-behind", &[("a.txt", "one\n")]);
        std::fs::create_dir(t.wt.join(name)).unwrap();
        std::fs::write(t.wt.join(name).join("f.txt"), "x\n").unwrap();
        t.commit();
        t.base = git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        std::fs::remove_dir_all(t.wt.join(name)).unwrap();
        let out = t.repo.base().join("out");
        write_file(&out, "f.txt", "x\n");
        let made = std::process::Command::new("mkfifo")
            .arg(out.join(".gitattributes"))
            .status();
        assert!(made.unwrap().success());
        link_dir(&out, &t.wt.join(name));
        t.write("a.txt", "two\n");
        let why = "(Its Name Cannot Be Shown Exactly)";
        assert_eq!(
            t.lines(),
            [
                "Modified a.txt +1 -1".to_owned(),
                format!("Added d\u{FFFD} +? -? {why}"),
                format!("Deleted d\u{FFFD}/f.txt +? -? {why}"),
            ]
        );
    }

    /// Windows has no name for these bytes. Git makes one up, and goes where
    /// that leads.
    #[cfg(windows)]
    #[test]
    fn test_a_name_that_windows_does_not_have_is_told_as_not_compared() {
        const WHY: &str = "(Its Name Is Not Possible On Windows)";
        let mut t = thread(
            "raw-windows",
            &[("a.txt", "one\n"), ("d\u{e9}/f.txt", "x\n")],
        );
        let blob = git_in(&t.wt, &["rev-parse", "HEAD:a.txt"]).stdout_trimmed();
        let put = |mode: &str, names: &[&[u8]]| {
            let entry = |name: &&[u8]| {
                let entry = format!("{mode} {blob}\t").into_bytes();
                [&entry, *name, b"\0"].concat()
            };
            let list: Vec<u8> = names.iter().flat_map(entry).collect();
            let add = args_in(&t.wt, &["update-index", "-z", "--index-info"]);
            let added = cli::run_with_stdin(&add, &list, READ_TIMEOUT).unwrap();
            assert!(added.success(), "{}", added.stderr);
        };
        put("100644", &[b"d\xff/f.txt", b"k\xfe"]);
        git_in(&t.wt, &["commit", "-m", "bytes"]);
        t.base = git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        put("0", &[b"k\xfe"]);
        put("100644", &[b"new\xfd/f.txt", b"none/k\xfc"]);
        // Where git comes to by these names, all is as the index says.
        let out = t.repo.base().join("out");
        write_file(&out, "f.txt", "one\n");
        link_dir(&out, &t.wt.join("d\u{ff}"));
        t.write("k\u{fe}", "one\n");
        t.write("a.txt", "two\n");
        t.write("d\u{e9}/f.txt", "y\n");
        assert_eq!(
            t.lines(),
            [
                "Modified a.txt +1 -1",
                "Modified d\u{e9}/f.txt +1 -1",
                "Added d\u{ff} +1 -0",
                "Added k\u{fe} +1 -0",
            ]
        );
        assert_eq!(
            not_compared(&t),
            [
                "d\u{FFFD}/f.txt",
                "k\u{FFFD}",
                "new\u{FFFD}/f.txt",
                "none/k\u{FFFD}"
            ]
            .map(|name| format!("{name} {WHY}"))
        );
        let refusal = "Not Shown: Its Name Is Not Possible On Windows.";
        assert_eq!(t.refusal("d\u{FFFD}/f.txt"), refusal);
    }

    /// A tree of `files` names, by three trees of 100 names each that lead to one
    /// another and one above them.
    fn put_bomb(t: &Thread, top: usize) -> String {
        let blob = git_in(&t.wt, &["rev-parse", "HEAD:a.txt"]).stdout_trimmed();
        let mut below = ("100644 blob", blob);
        for names in [100, 100, 100, top] {
            let list: Vec<String> = (0..names)
                .map(|name| format!("{} {}\tn{name:02}\n", below.0, below.1))
                .collect();
            let make = args_in(&t.wt, &["mktree"]);
            let list = list.concat();
            let made = cli::run_with_stdin(&make, list.as_bytes(), READ_TIMEOUT).unwrap();
            assert!(made.success(), "{}", made.stderr);
            below = ("040000 tree", made.stdout_trimmed());
        }
        below.1
    }

    /// A few small trees can stand for more files than git has memory for.
    #[test]
    fn test_a_base_that_stands_for_too_many_files_is_not_written_out() {
        let mut t = thread("bomb-base", &[("a.txt", "one\n")]);
        let commit =
            |tree: &str| git_in(&t.wt, &["commit-tree", "-m", "many", tree]).stdout_trimmed();
        let (few, many) = (put_bomb(&t, 0), put_bomb(&t, 10));
        let (few, many) = (commit(&few), commit(&many));
        t.base = few;
        let all = ["Added README.md +1 -0", "Added a.txt +1 -0"];
        assert_eq!(t.lines(), all, "the control");
        t.base = many;
        let at = Instant::now();
        assert_eq!(changes(&t.wt, &t.base).unwrap_err().to_string(), TOO_MANY);
        assert_eq!(t.refusal("a.txt"), TOO_MANY);
        assert!(at.elapsed() < Duration::from_secs(40), "{:?}", at.elapsed());
    }

    /// Git walks as deep as the folders are, and so does a read, but not from the
    /// top for each of them in such a way that a small index holds it for hours.
    #[test]
    fn test_a_submodule_in_a_deep_folder_does_not_hold_the_read() {
        // macOS has no path of more than 1,024 bytes.
        let depth = if cfg!(target_os = "macos") { 400 } else { 900 };
        let mut t = thread("deep-module", &[("a.txt", "one\n")]);
        let name = format!("{}sub", "a/".repeat(depth));
        let mut dir = t.wt.canonicalize().unwrap();
        for part in name.split('/') {
            dir.push(part);
        }
        std::fs::create_dir_all(dir.join("x")).unwrap();
        let mut index = b"DIRC\0\0\0\x02\0\0\0\x01".to_vec();
        index.push(1);
        index.resize(12 + 24, 0);
        index.extend(0o160_000_u32.to_be_bytes());
        index.resize(12 + 40, 0);
        index.extend([0xAB; 20]);
        index.extend(u16::try_from(name.len()).unwrap().to_be_bytes());
        index.extend(name.bytes());
        index.resize(12 + (62 + name.len() + 1).next_multiple_of(8), 0);
        index.extend([0; 20]);
        let path = git_in(&t.wt, &["rev-parse", "--git-path", "index"]).stdout_trimmed();
        std::fs::write(t.wt.join(path), index).unwrap();
        t.base = git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        // A look that begins anew at each folder takes over 8 s here. A busy
        // machine can hold one read for that long, but not each of three.
        let mut took = Vec::new();
        while took.len() < 3 && took.iter().all(|one| *one >= Duration::from_secs(4)) {
            let at = Instant::now();
            assert_eq!(
                not_compared(&t),
                [format!("{name} (A Submodule, With A History Of Its Own)")]
            );
            took.push(at.elapsed());
        }
        assert!(
            took.iter().min() < Some(&Duration::from_secs(4)),
            "{took:?}"
        );
    }

    /// An index with no more than the entry of a folder, `z/`, that is `tree`.
    fn put_folded_index(t: &Thread, tree: &str) {
        put_index_of_folders(t, 3, &[("z/", tree)]);
    }

    /// An index of the `version` with no more than an entry for each of `folders`:
    /// its name, with a `/` behind it, and its tree.
    fn put_index_of_folders(t: &Thread, version: u8, folders: &[(&str, &str)]) {
        let mut index = b"DIRC\0\0\0".to_vec();
        index.push(version);
        index.extend(u32::try_from(folders.len()).unwrap().to_be_bytes());
        let mut before = "";
        for (name, tree) in folders {
            let start = index.len();
            index.resize(start + 24, 0);
            index.extend(0o040_000_u32.to_be_bytes());
            index.resize(start + 40, 0);
            index.extend(oid_bytes(tree));
            // "More flags" and, of these, "skip worktree".
            index.extend([0x40, u8::try_from(name.len()).unwrap(), 0x40, 0]);
            if version == 4 {
                // What the two names have in common is not written again.
                let same = name.bytes().zip(before.bytes());
                let same = same.take_while(|(one, other)| one == other).count();
                index.push(u8::try_from(before.len() - same).unwrap());
                index.extend(name[same..].bytes().chain([0]));
                before = name;
            } else {
                index.extend(name.bytes());
                let len = index.len() - start + 1;
                index.resize(start + len.next_multiple_of(8), 0);
            }
        }
        index.extend(b"sdir\0\0\0\0");
        index.extend([0; 20]);
        let path = git_in(&t.wt, &["rev-parse", "--git-path", "index"]).stdout_trimmed();
        std::fs::write(t.wt.join(path), index).unwrap();
    }

    /// The tree with the one file `name`, which has the text of `a.txt`.
    fn tree_of(t: &Thread, name: &str) -> String {
        let blob = git_in(&t.wt, &["rev-parse", "HEAD:a.txt"]).stdout_trimmed();
        let make = args_in(&t.wt, &["mktree"]);
        let list = format!("100644 blob {blob}\t{name}\n");
        let made = cli::run_with_stdin(&make, list.as_bytes(), READ_TIMEOUT).unwrap();
        assert!(made.success(), "{}", made.stderr);
        made.stdout_trimmed()
    }

    /// Two packs can have two trees of one name, and a git that looks for an
    /// object that is missing begins anew with the newer pack. So no folder whose
    /// tree is missing comes before git, which would then give the next one names
    /// that nobody has looked at.
    #[test]
    fn test_git_meets_no_folder_of_the_index_whose_tree_is_missing() {
        for version in [3, 4] {
            let t = thread("folder-two-packs", &[("a.txt", "one\n")]);
            let [first, seen, unseen] = ["first.txt", "seen.txt", "unseen.txt"];
            let [first, seen, unseen] = [first, seen, unseen].map(|name| tree_of(&t, name));
            let missing = "12".repeat(20);
            let both = [(&*first, &*first), (&*seen, &*seen)];
            put_pack(&t.wt, &both, Duration::from_hours(1));
            put_pack(&t.wt, &[(&seen, &unseen)], Duration::from_mins(1));
            // The names around the missing ones begin as these do.
            let folders = [
                ("fold/", &*first),
                ("folder/", &missing),
                ("folders/", &missing),
                ("foldery/", &seen),
                ("z/", &missing),
            ];
            put_index_of_folders(&t, version, &folders);
            let until = Instant::now() + SCAN_TIMEOUT;
            let sealed = Sealed::open_within(&t.wt, until, MAX_PIECE).unwrap();
            let list = sealed.run(&["ls-files"], None, 10_000).unwrap().output;
            assert_eq!(
                list.stdout_trimmed(),
                "fold/first.txt\nfoldery/seen.txt",
                "version {version}: {}",
                list.stderr
            );
        }
    }

    /// The same for the base: a file that is as new as the index is compared with
    /// its object while git walks through the base, and the pack that this one is
    /// in comes first from then on.
    #[test]
    fn test_no_file_is_read_while_the_base_is_walked_through() {
        let next_year = SystemTime::now() + Duration::from_hours(365 * 24);
        // The last second that an index can name.
        let last = SystemTime::UNIX_EPOCH + Duration::from_secs(u32::MAX.into());
        for time in [next_year, last] {
            let mut t = thread("base-two-packs", &[("a.txt", "one\n")]);
            // Git has to look at the object to know what to do with the line ends.
            t.repo.git(&["config", "core.autocrlf", "true"]);
            t.write("a.txt", "one\r\n");
            // So that the index has its size; its object stays as it is.
            git_in(&t.wt, &["add", "a.txt"]);
            let file = File::options().write(true).open(t.wt.join("a.txt"));
            file.unwrap().set_modified(time).unwrap();

            let [seen, unseen] = ["seen.txt", "unseen.txt"].map(|name| tree_of(&t, name));
            let blob = git_in(&t.wt, &["rev-parse", "HEAD:a.txt"]).stdout_trimmed();
            let root = format!("100644 blob {blob}\ta.txt\n040000 tree {seen}\tz\n");
            let make = args_in(&t.wt, &["mktree"]);
            let root = cli::run_with_stdin(&make, root.as_bytes(), READ_TIMEOUT).unwrap();
            let commit = ["commit-tree", "-m", "folder", &root.stdout_trimmed()];
            t.base = git_in(&t.wt, &commit).stdout_trimmed();
            put_pack(&t.wt, &[(&seen, &seen)], Duration::from_mins(1));
            let both = [(&*blob, &*blob), (&*seen, &*unseen)];
            put_pack(&t.wt, &both, Duration::from_hours(1));
            assert_eq!(
                t.lines(),
                ["Added README.md +1 -0", "Deleted z/seen.txt +0 -1"],
                "the file is of {time:?}"
            );
        }
    }

    /// Between the refresh and the comparison git looks at the size and the times
    /// of a file, and whoever keeps both is told by the next read.
    #[test]
    fn test_a_file_that_changes_during_the_read_is_told() {
        let t = thread("change-between", &[("a.txt", "one\n"), ("b.txt", "one\n")]);
        let set_time = |name: &str, time| {
            let file = File::options().write(true).open(t.wt.join(name));
            file.unwrap().set_modified(time).unwrap();
        };
        let next_year = SystemTime::now() + Duration::from_hours(365 * 24);
        set_time("b.txt", next_year);
        let mut read = ThreadRead::open(&t.wt, &t.base, CAPS).unwrap();
        let mut paths = || {
            let compared = read.compare(true).unwrap();
            let paths = compared.entries.into_iter().map(|entry| entry.path);
            paths.collect::<Vec<_>>()
        };
        assert_eq!(paths(), [""; 0]);
        t.write("a.txt", "two\n");
        set_time("a.txt", next_year);
        assert_eq!(paths(), ["a.txt"]);
        t.write("b.txt", "two\n");
        set_time("b.txt", next_year);
        assert_eq!(
            t.lines(),
            ["Modified a.txt +1 -1", "Modified b.txt +1 -1"],
            "the next read"
        );
    }

    /// The same by a folder of a sparse index, which git replaces by all that is
    /// below it as soon as it loads the index.
    #[test]
    fn test_a_folder_of_the_index_that_stands_for_too_many_files_is_not_written_out() {
        let t = thread("bomb-index", &[("a.txt", "one\n")]);
        for (top, is_too_many) in [(1, false), (10, true)] {
            let tree = if is_too_many {
                put_bomb(&t, top)
            } else {
                "0".repeat(40)
            };
            put_folded_index(&t, &tree);
            let at = Instant::now();
            let read = changes(&t.wt, &t.base).map(drop);
            assert_eq!(read.is_err(), is_too_many, "{read:?}");
            if is_too_many {
                assert_eq!(read.unwrap_err().to_string(), TOO_MANY);
                assert_eq!(t.refusal("a.txt"), TOO_MANY);
            }
            assert!(at.elapsed() < Duration::from_secs(40), "{:?}", at.elapsed());
        }
    }

    /// Puts a pack into the repository of `t` that says that `oid` is a blob, and
    /// cannot be read. Git asks the packs first, does not check what they say, and
    /// goes on to the next object of the name when it cannot read one.
    fn put_lie(t: &Thread, oid: &str) {
        let id = oid_bytes(oid);
        // A blob of 50 bytes, and no text that zlib takes.
        let mut pack = b"PACK\0\0\0\x02\0\0\0\x01\xB2\x03".to_vec();
        pack.extend([0xFF; 60]);
        pack.extend([0xCD; 20]);
        let mut index = b"\xFFtOc\0\0\0\x02".to_vec();
        index.extend((0..=255).flat_map(|first| u32::from(first >= id[0]).to_be_bytes()));
        index.extend(id);
        // The checksum of the object, where it is, and that of each file.
        index.extend([0; 4]);
        index.extend(12_u32.to_be_bytes());
        index.extend([0xCD; 20]);
        index.extend([0; 20]);
        let packs = ["rev-parse", "--git-path", "objects/pack"];
        let packs = t.wt.join(git_in(&t.wt, &packs).stdout_trimmed());
        std::fs::create_dir_all(&packs).unwrap();
        let name = format!("pack-{}", "cd".repeat(20));
        std::fs::write(packs.join(format!("{name}.pack")), pack).unwrap();
        std::fs::write(packs.join(format!("{name}.idx")), index).unwrap();
        let ask = args_in(&t.wt, &["cat-file", "--batch-check=%(objecttype)"]);
        let said = cli::run_with_stdin(&ask, oid.as_bytes(), READ_TIMEOUT).unwrap();
        assert_eq!(said.stdout_trimmed(), "blob", "the control");
    }

    /// What git calls the tree of such a folder does not keep it from being
    /// counted.
    #[test]
    fn test_a_folder_of_the_index_is_counted_whatever_git_calls_its_tree() {
        let t = thread("bomb-lie", &[("a.txt", "one\n")]);
        let tree = put_bomb(&t, 10);
        put_lie(&t, &tree);
        put_folded_index(&t, &tree);
        let why = changes(&t.wt, &t.base).unwrap_err().to_string();
        assert_eq!(why, TOO_MANY);
        // Nor is a folder that has no tree one without a file.
        let blob = git_in(&t.wt, &["rev-parse", "HEAD:a.txt"]).stdout_trimmed();
        put_folded_index(&t, &blob);
        assert!(changes(&t.wt, &t.base).is_err());
    }

    /// In version 4 of an index a name begins as the one before it, so half a
    /// megabyte can stand for more than half a gigabyte of names.
    #[test]
    fn test_a_small_index_that_stands_for_too_many_names_is_not_loaded() {
        const LONG: usize = 90_000;
        let t = thread("long-names", &[("a.txt", "one\n")]);
        let path = git_in(&t.wt, &["rev-parse", "--git-path", "index"]).stdout_trimmed();
        for (names, is_too_many) in [(10_u32, false), (6_000, true)] {
            let mut index = b"DIRC\0\0\0\x04".to_vec();
            index.extend(names.to_be_bytes());
            for number in 0..names {
                let start = index.len();
                index.resize(start + 24, 0);
                index.extend(0o100_644_u32.to_be_bytes());
                index.resize(start + 40, 0);
                index.extend([0xAB; 20]);
                index.extend([0x0F, 0xFF]);
                // How much of the name before goes, and what comes instead.
                if number == 0 {
                    index.push(0);
                    index.resize(index.len() + LONG, b'a');
                } else {
                    index.push(4);
                }
                index.extend(format!("{number:04}\0").bytes());
            }
            index.extend([0; 20]);
            assert!(index.len() < 600_000);
            std::fs::write(t.wt.join(&path), index).unwrap();
            let read = changes(&t.wt, &t.base).map(drop);
            let why = read.err().map(|error| error.to_string());
            assert_eq!(why.as_deref() == Some(TOO_MANY), is_too_many, "{why:?}");
        }
    }

    /// Git puts the names of such a folder in the index as its tree has them, also
    /// one that leads out of the worktree.
    #[test]
    fn test_a_folder_of_the_index_with_a_name_that_leads_out_is_no_answer() {
        let t = thread("folder-out", &[("a.txt", "one\n")]);
        let blob = git_in(&t.wt, &["rev-parse", "HEAD:a.txt"]).stdout_trimmed();
        let put_tree = |mode: &str, name: &str, oid: &str| {
            let tree = [format!("{mode} {name}\0").as_bytes(), &oid_bytes(oid)].concat();
            let put = ["hash-object", "-t", "tree", "--literally", "-w", "--stdin"];
            let put = cli::run_with_stdin(&args_in(&t.wt, &put), &tree, READ_TIMEOUT).unwrap();
            assert!(put.success(), "{}", put.stderr);
            put.stdout_trimmed()
        };
        let file = put_tree("100644", "f.txt", &blob);
        for (name, leads_out) in [("d", false), ("..", true)] {
            put_folded_index(&t, &put_tree("40000", name, &file));
            let read = changes(&t.wt, &t.base).map(drop);
            assert_eq!(read.is_err(), leads_out, "{name}: {read:?}");
            if let Err(error) = read {
                assert!(error.to_string().contains("leads out"), "{error}");
            }
        }
    }

    /// A few kilobytes of a repository can stand for hundreds of megabytes, and
    /// git would take forty bytes for each empty line of them.
    #[test]
    fn test_git_gives_up_over_a_file_too_large_for_it_and_the_list_does_not() {
        const LINES: usize = 20_000_000;
        let files = [("a.txt", "one\n"), (".gitattributes", "large diff\n")];
        let mut t = thread("large", &files);
        let mut large = vec![b'\n'; LINES];
        std::fs::write(t.wt.join("large"), &large).unwrap();
        t.commit();
        t.base = git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        large[LINES / 2] = b'x';
        std::fs::write(t.wt.join("large"), &large).unwrap();
        t.write("a.txt", "two\n");
        let read = ThreadRead::open(&t.wt, &t.base, CAPS).unwrap();
        let ran = read.diff(&[], &["--no-renames", "--numstat"], SCAN_TIMEOUT);
        let ran = ran.unwrap();
        assert!(
            ran.output.stderr.contains("allocat"),
            "{}",
            ran.output.stderr
        );
        drop(read);
        assert_eq!(
            t.lines(),
            [
                "Modified a.txt +? -?",
                "Modified large +? -? (Larger Than 5 MB)"
            ]
        );
        assert_eq!(body(&t.patch("a.txt")), ["-one", "+two"]);
    }

    /// To convert the line ends of a file git needs all of it, and gives up over
    /// one that it may not hold.
    #[test]
    fn test_a_file_too_large_to_be_converted_is_named_and_the_others_are_compared() {
        const SMALL: Caps = Caps {
            // Between the size of the table with LF and that with CRLF.
            piece: 5_900_000,
            ..CAPS
        };
        let t = thread("too-large", &[("a.txt", "one\n")]);
        t.repo.git(&["config", "core.autocrlf", "true"]);
        let large = "a line of a table\r\n".repeat(320_000);
        t.write("large.csv", &large);
        t.write("s/secret.csv", &large);
        t.commit();
        t.write("a.txt", "two\r\n");
        t.write("new.txt", "new\n");
        let base = |t: &Thread| git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        for is_in_base in [false, true] {
            let t = Thread {
                base: if is_in_base { base(&t) } else { t.base.clone() },
                repo: TempRepo::new("unused"),
                wt: t.wt.clone(),
            };
            // Written again as it was, and at another second: git on Linux may
            // compare no more of a time.
            for (name, hours) in [("large.csv", 2), ("s/secret.csv", 3)] {
                t.write(name, &large);
                let hours = Duration::from_hours(hours + u64::from(is_in_base));
                let file = File::options().write(true).open(t.wt.join(name));
                let file = file.unwrap();
                file.set_modified(SystemTime::now() - hours).unwrap();
            }
            // As git keeps the large ones, and small enough.
            t.write("copy.csv", &large.replace('\r', ""));
            git_in(&t.wt, &["add", "copy.csv"]);
            let read = changes_within(&t.wt, &t.base, SMALL).unwrap();
            let lines: Vec<String> = read.files.iter().map(line).collect();
            assert_eq!(
                lines,
                [
                    "Modified a.txt +1 -1",
                    "Added copy.csv +? -? (Larger Than 5 MB)",
                    "Added new.txt +1 -0"
                ]
            );
            let why = "It Is Too Large To Be Compared Here";
            let not_compared: Vec<_> = read.not_compared.iter().map(|it| &*it.path).collect();
            assert_eq!(not_compared, ["large.csv", "s/secret.csv"]);
            assert!(read.not_compared.iter().all(|it| it.why == why));
            let shown = |path| file_diff_within(&t.wt, &t.base, path, SMALL);
            assert_eq!(body(&shown("a.txt").unwrap().patch), ["-one", "+two"]);
            assert_eq!(
                shown("large.csv").unwrap_err().to_string(),
                format!("Not Shown: {why}.")
            );
        }
        // Of another size it is another file, and git need not read it for that.
        // Git reads one that is as new as the index.
        let old = SystemTime::now() - Duration::from_hours(1);
        let secret = File::options().write(true).open(t.wt.join("s/secret.csv"));
        secret.unwrap().set_modified(old).unwrap();
        git_in(&t.wt, &["add", "-A"]);
        let t = Thread {
            base: base(&t),
            ..t
        };
        t.write("large.csv", &format!("{large}one more\r\n"));
        let read = changes_within(&t.wt, &t.base, SMALL).unwrap();
        let lines: Vec<String> = read.files.iter().map(line).collect();
        assert_eq!(
            lines,
            [
                "Modified a.txt +? -?",
                "Added copy.csv +? -? (Larger Than 5 MB)",
                "Modified large.csv +? -? (Larger Than 5 MB)",
                "Added new.txt +? -?"
            ]
        );
        assert_eq!(not_compared(&t), [""; 0]);
    }

    /// Takes the object that `name` stands for out of the repository, where it
    /// has a file of its own.
    fn lose(t: &Thread, name: &str) {
        let oid = git_in(&t.wt, &["rev-parse", name]).stdout_trimmed();
        let object = format!("objects/{}/{}", &oid[..2], &oid[2..]);
        let object = git_in(&t.wt, &["rev-parse", "--git-path", &object]).stdout_trimmed();
        let object = t.wt.join(object);
        #[cfg(windows)]
        {
            let mut permissions = std::fs::metadata(&object).unwrap().permissions();
            #[expect(
                clippy::permissions_set_readonly_false,
                reason = "Windows deletes no file that may only be read"
            )]
            permissions.set_readonly(false);
            std::fs::set_permissions(&object, permissions).unwrap();
        }
        std::fs::remove_file(object).unwrap();
    }

    /// Nobody can say what a folder of a sparse index has whose tree is missing. So
    /// it is named, and none of its files is told as unchanged, as deleted or as
    /// the old name of another one.
    #[test]
    fn test_a_folder_of_the_index_whose_tree_is_missing_is_told_as_not_compared() {
        let files = [
            ("in/a.txt", "one\n"),
            ("out/.env", "KEY=1\nHOST=2\nPORT=3\n"),
            ("out/f.txt", "1\n2\n3\n"),
            ("out/moved.txt", TEN),
            ("outer/gone.txt", "gone\n"),
        ];
        let t = thread("folder-missing", &files);
        t.write("out/f.txt", "1\ntwo\n3\n");
        std::fs::rename(t.wt.join("out/moved.txt"), t.wt.join("in/moved.txt")).unwrap();
        std::fs::remove_file(t.wt.join("outer/gone.txt")).unwrap();
        t.write("outer/kept.txt", "kept\n");
        t.write("newdir/key.txt", "new\n");
        t.write("newdir/deep/more.txt", "more\n");
        t.commit();
        git_in(
            &t.wt,
            &["sparse-checkout", "set", "--cone", "--sparse-index", "in"],
        );
        assert_eq!(not_compared(&t), [""; 0]);
        let whole = t.read();
        let paths: Vec<&str> = whole.files.iter().map(|file| &*file.path).collect();
        let all = [
            "in/moved.txt",
            "newdir/deep/more.txt",
            "newdir/key.txt",
            "out/f.txt",
            "outer/gone.txt",
            "outer/kept.txt",
        ];
        assert_eq!(paths, all, "the control");

        lose(&t, "HEAD:newdir");
        lose(&t, "HEAD:out");
        let why = "Its Content Is Not On This Machine";
        let named = [format!("newdir ({why})"), format!("out ({why})")];
        let of_outer = ["Deleted outer/gone.txt +0 -1", "Added outer/kept.txt +1 -0"];
        assert_eq!(not_compared(&t), named);
        assert_eq!(
            t.lines(),
            [&["Added in/moved.txt +? -?"][..], &of_outer].concat()
        );
        assert!(!t.read().truncated);
        let inside = ["newdir", "newdir/key.txt", "newdir/deep/more.txt"];
        for path in inside.iter().chain(&["out/f.txt", "out/moved.txt"]) {
            assert_eq!(t.refusal(path), format!("Not Shown: {why}."), "{path}");
        }
        assert_eq!(t.refusal("in/a.txt"), UNCHANGED);
        assert!(t.patch("in/moved.txt").contains("new file mode"));

        // What is on the disk is compared all the same, and a credential of such a
        // folder may be any new file.
        t.write("out/f.txt", "1\nzwei\n3\n");
        t.write("out/new.txt", "new\n");
        t.write("notes.txt", "KEY=1\nHOST=2\nPORT=3\n");
        assert_eq!(not_compared(&t), named);
        let credential = "Looks Like A Credential";
        let notes = format!("Added notes.txt +? -? ({credential})");
        assert_eq!(
            t.lines(),
            [
                &[
                    "Added in/moved.txt +? -?",
                    &*notes,
                    "Modified out/f.txt +? -?"
                ][..],
                &["Added out/new.txt +1 -0"],
                &of_outer
            ]
            .concat()
        );
        assert_eq!(body(&t.patch("out/f.txt")), [" 1", "-2", "+zwei", " 3"]);
        let refusal = format!("Not Shown: {credential}.");
        assert_eq!(t.refusal("notes.txt"), refusal);
    }

    /// The same with an index that git does not write: a folder in another one is
    /// named with that, and one whose name does not say where it ends is no answer.
    #[test]
    fn test_a_missing_folder_is_named_once_and_with_an_end() {
        let t = thread("folder-forged", &[("a.txt", "one\n")]);
        let missing = "12".repeat(20);
        let folders = ["z-a/", "z/", "z/b/", "z/b/c/", "zz/"];
        put_index_of_folders(&t, 3, &folders.map(|name| (name, &*missing)));
        let why = "Its Content Is Not On This Machine";
        let named = ["z", "z-a", "zz"].map(|name| format!("{name} ({why})"));
        assert_eq!(not_compared(&t), named);
        assert_eq!(t.refusal("z/b/c/d.txt"), format!("Not Shown: {why}."));

        put_index_of_folders(&t, 3, &[("z", &missing)]);
        let why = changes(&t.wt, &t.base).unwrap_err().to_string();
        assert!(why.contains("does not end in `/`"), "{why}");
    }

    /// Git looks into a file that is as new as the index. An index of no time, or
    /// of one that has not come yet, does not keep it from that.
    #[test]
    fn test_the_time_of_the_index_hides_no_file_that_is_newer_than_now() {
        let now = SystemTime::now();
        let year = Duration::from_hours(365 * 24);
        for index_time in [SystemTime::UNIX_EPOCH, now + 2 * year] {
            let t = thread("index-time", &[("a.txt", "one\n")]);
            let set_time = |path: &Path, time| {
                let file = File::options().write(true).open(t.wt.join(path));
                file.unwrap().set_modified(time).unwrap();
            };
            let file = Path::new("a.txt");
            set_time(file, now + year);
            git_in(&t.wt, &["add", "a.txt"]);
            t.write("a.txt", "two\n");
            set_time(file, now + year);
            let index = git_in(&t.wt, &["rev-parse", "--git-path", "index"]).stdout_trimmed();
            set_time(index.as_ref(), index_time);
            assert_eq!(t.lines(), ["Modified a.txt +1 -1"], "{index_time:?}");
        }
    }

    /// Git compares what the index has for a file that a sparse checkout leaves
    /// out, and that is what the thread made of it.
    #[test]
    fn test_what_a_sparse_checkout_leaves_out_is_shown_as_the_index_has_it() {
        let files = [
            ("in/a.txt", "one\n"),
            ("out/f.txt", "1\n2\n3\n"),
            ("out/gone.txt", "gone\n"),
            ("out/same.txt", "same\n"),
            (".gitattributes", "out/bin -diff\nout/called.txt -diff\n"),
        ];
        let t = thread("sparse", &files);
        t.write("out/f.txt", "1\ntwo\n3\n");
        t.write("out/new.txt", "new\n");
        t.write("out/bin", "\0\u{1}");
        t.write("out/called.txt", "text\n");
        t.write("out/.env", "KEY=1\n");
        t.write("out/large.txt", &"x\n".repeat(3 * 1024 * 1024));
        std::fs::remove_file(t.wt.join("out/gone.txt")).unwrap();
        t.commit();
        git_in(&t.wt, &["sparse-checkout", "set", "--cone", "in"]);
        assert!(!t.wt.join("out").exists(), "the control");
        assert_eq!(
            t.lines(),
            [
                "Added out/.env +? -? (Looks Like A Credential)",
                "Added out/bin +? -?",
                "Added out/called.txt +? -?",
                "Modified out/f.txt +1 -1",
                "Deleted out/gone.txt +0 -1",
                "Added out/large.txt +? -? (Larger Than 5 MB)",
                "Added out/new.txt +1 -0",
            ]
        );
        assert_eq!(body(&t.patch("out/f.txt")), [" 1", "-2", "+two", " 3"]);
        let new = t.patch("out/new.txt");
        assert!(new.contains("new file mode 100644"), "{new}");
        assert_eq!(body(&new), ["+new"]);
        assert!(t.patch("out/bin").contains("Binary files"));
        assert_eq!(body(&t.patch("out/called.txt")), ["+text"]);
        assert_eq!(body(&t.patch("out/gone.txt")), ["-gone"]);
        assert_eq!(t.refusal("out/same.txt"), UNCHANGED);

        // Without the mark git calls them deleted, and the patterns do not.
        let shown = t.lines();
        git_in(
            &t.wt,
            &[
                "update-index",
                "--no-skip-worktree",
                "out/f.txt",
                "out/same.txt",
            ],
        );
        let status = git_in(&t.wt, &["status", "--porcelain"]).stdout_trimmed();
        assert!(status.contains("D out/same.txt"), "the control: {status}");
        assert_eq!(t.lines(), shown);
        assert_eq!(body(&t.patch("out/f.txt")), [" 1", "-2", "+two", " 3"]);

        // What the index has need not be on this machine, as in a partial clone.
        lose(&t, "HEAD:out/new.txt");
        let why = "Its Content Is Not On This Machine";
        let lines = t.lines();
        assert_eq!(lines[3], "Modified out/f.txt +? -?");
        assert_eq!(lines[6], format!("Added out/new.txt +? -? ({why})"));
        assert_eq!(t.refusal("out/new.txt"), format!("Not Shown: {why}."));
    }

    /// Git has no mark for an entry that is unmerged, and a merge leaves some whose
    /// name is nowhere on the disk: the old one of a file that both sides renamed. The
    /// conflict is shown as without the patterns that leave it out, and all else too.
    #[test]
    fn test_a_conflict_that_a_sparse_checkout_leaves_out_is_shown_as_without_it() {
        for kind in ["renamed twice", "removed", "deleted here", "a submodule"] {
            let t = thread(
                "sparse-conflict",
                &[("in/a.txt", "one\n"), ("out/b.txt", TEN)],
            );
            let link = |wt: &Path, oid: String| {
                let entry = format!("160000,{oid},out/lib");
                git_in(wt, &["update-index", "--add", "--cacheinfo", &entry]);
            };
            let theirs = t.repo.root();
            match kind {
                "renamed twice" => {
                    git_in(theirs, &["mv", "out/b.txt", "out/theirs.txt"]);
                    git_in(&t.wt, &["mv", "out/b.txt", "out/ours.txt"]);
                }
                "a submodule" => {
                    link(theirs, "1".repeat(40));
                    link(&t.wt, "2".repeat(40));
                }
                _ => {
                    write_file(theirs, "out/b.txt", &format!("{TEN}theirs\n"));
                    git_in(theirs, &["add", "out"]);
                    if kind == "removed" {
                        t.write("out/b.txt", &format!("{TEN}ours\n"));
                        git_in(&t.wt, &["add", "out"]);
                    } else {
                        git_in(&t.wt, &["rm", "-q", "out/b.txt"]);
                    }
                }
            }
            git_in(theirs, &["commit", "-qm", "theirs"]);
            git_in(&t.wt, &["commit", "-qm", "ours"]);
            let shown = || {
                let merge = args_in(&t.wt, &["merge", "main"]);
                assert!(!cli::run(&merge, SCAN_TIMEOUT).unwrap().success(), "{kind}");
                if kind == "a submodule" {
                    // Git makes an empty folder for one now and then.
                    let _ = std::fs::remove_dir(t.wt.join("out/lib"));
                } else {
                    let _ = std::fs::remove_file(t.wt.join("out/b.txt"));
                }
                t.write("in/a.txt", "two\n");
                let read = t.read();
                let patches = read.files.iter().map(|file| {
                    let patch = file_diff(&t.wt, &t.base, Path::new(&file.path));
                    patch.map_or_else(|error| error.to_string(), |diff| diff.patch)
                });
                let shown: Vec<_> = read.files.iter().map(line).zip(patches).collect();
                write_file(&t.wt, "in/a.txt", "one\n");
                shown
            };
            let whole = shown();
            git_in(&t.wt, &["merge", "--abort"]);
            git_in(&t.wt, &["sparse-checkout", "set", "in"]);
            let sparse = shown();
            assert_eq!(sparse, whole, "{kind}");
            let lines: Vec<&str> = sparse.iter().map(|(line, _)| line.as_str()).collect();
            assert_eq!(lines[0], "Modified in/a.txt +1 -1", "{kind}");
            assert_eq!(body(&sparse[0].1), ["-one", "+two"], "{kind}");
            if kind == "renamed twice" {
                assert!(lines.contains(&"Added out/theirs.txt +10 -0"), "{lines:?}");
            }
        }
    }

    /// Git tells what differs by lines, and a name with a line feed takes two. The
    /// second one is no name of the index, so there is nothing to mark.
    #[cfg(unix)]
    #[test]
    fn test_a_part_of_a_name_that_a_sparse_checkout_leaves_out_is_no_file_of_it() {
        let t = thread("sparse-line-feed", &[("in/a\nb.txt", "one\n")]);
        let patterns = ["sparse-checkout", "set", "--no-cone", "/*", "!/b.txt"];
        git_in(&t.wt, &patterns);
        t.write("in/a\nb.txt", "two\n");
        assert_eq!(t.lines(), ["Modified in/a\nb.txt +1 -1"]);
    }

    /// The bit of a file that git does not know is as good as that of one it does.
    #[cfg(unix)]
    #[test]
    fn test_the_mode_of_an_untracked_file_is_its_own() {
        let t = thread("mode", &[("a.sh", "one\n"), ("b.sh", "one\n")]);
        t.write("new.sh", "new\n");
        for name in ["a.sh", "new.sh"] {
            allow(&t.wt.join(name), 0o755);
        }
        let tracked = t.patch("a.sh");
        assert!(tracked.contains("old mode 100644\nnew mode 100755\n"));
        assert!(t.patch("new.sh").contains("new file mode 100755\n"));
        git_in(&t.wt, &["rm", "--cached", "a.sh", "b.sh"]);
        assert_eq!(t.patch("a.sh"), tracked, "it left the index");
        assert_eq!(t.patch("b.sh"), "");
        // Where the bit says nothing, git does not look at it either.
        t.repo.git(&["config", "core.fileMode", "false"]);
        assert!(t.patch("new.sh").contains("new file mode 100644\n"));
        assert_eq!(t.patch("a.sh"), "");
    }

    #[test]
    fn test_a_file_that_left_the_index_and_not_the_disk_is_one_entry() {
        let t = thread("uncached", &[("a.txt", "one\n")]);
        git_in(&t.wt, &["rm", "--cached", "a.txt"]);
        assert_eq!(t.lines(), ["Modified a.txt +? -?"]);
        assert!(t.read().files[0].untracked);
    }

    /// An older git is not asked for new files on Windows. The answer says so, and
    /// a file that git calls deleted and that is still there is not told as gone.
    #[test]
    fn test_a_git_that_is_not_asked_for_new_files_says_why() {
        const OLD: Caps = Caps {
            lists_others: || false,
            ..CAPS
        };
        let names = [".gitignore", "a.txt", "gone.txt", "kept.log", "Name.txt"];
        let t = thread("old-git", &names.map(|name| (name, "one\n")));
        git_in(&t.wt, &["mv", "Name.txt", "name.txt"]);
        t.write("name.txt", "other\n");
        git_in(&t.wt, &["add", "name.txt"]);
        git_in(&t.wt, &["rm", "--cached", "a.txt", "kept.log"]);
        t.write(".gitignore", "*.log\n");
        std::fs::remove_file(t.wt.join("gone.txt")).unwrap();
        t.write("new.txt", "new\n");
        let list = |caps| {
            let read = changes_within(&t.wt, &t.base, caps).unwrap();
            let lines: Vec<String> = read.files.iter().map(line).collect();
            (lines, read.truncated, read.why_truncated)
        };
        let mut all = vec![
            "Modified .gitignore +1 -1",
            "Deleted Name.txt +0 -1",
            "Added name.txt +1 -0",
            "Modified a.txt +? -?",
            "Deleted gone.txt +0 -1",
            "Deleted kept.log +0 -1",
            "Added new.txt +1 -0",
        ];
        let mut expected = all.clone();
        expected.sort_by_key(|line| line.split(' ').rfind(|word| word.contains('.')));
        let (lines, truncated, why) = list(CAPS);
        assert_eq!(lines, expected, "the control");
        assert!(!truncated && why.is_none());

        all.pop();
        all.sort_by_key(|line| line.split(' ').rfind(|word| word.contains('.')));
        let (lines, truncated, why) = list(OLD);
        assert_eq!(lines, all);
        assert!(truncated);
        assert_eq!(why.as_deref(), Some(NEEDS_NEWER_GIT));

        t.write("a.txt", "two\n");
        let shown = file_diff_within(&t.wt, &t.base, "a.txt", OLD).unwrap();
        assert_eq!(body(&shown.patch), ["-one", "+two"]);
    }

    #[test]
    fn test_the_base_is_compared_wherever_head_is() {
        let t = thread("head", &[("a.txt", "one\n")]);
        t.write("a.txt", "two\n");
        t.commit();
        git_in(&t.wt, &["checkout", "--detach"]);
        assert_eq!(t.lines(), ["Modified a.txt +1 -1"], "a detached HEAD");
        t.repo.write("upstream.txt", "x\n");
        t.repo.git(&["add", "."]);
        t.repo.git(&["commit", "-m", "upstream"]);
        git_in(&t.wt, &["rebase", "main"]);
        assert_eq!(
            t.lines(),
            ["Modified a.txt +1 -1", "Added upstream.txt +1 -0"],
            "what came with a rebase is here too"
        );
        git_in(&t.wt, &["checkout", "--orphan", "fresh"]);
        assert_eq!(t.read().head_commit, None);
        assert_eq!(t.lines().len(), 2);
    }

    #[test]
    fn test_line_ends_that_git_converts_are_no_change() {
        let t = thread("crlf", &[("a.txt", "one\ntwo\n")]);
        t.repo.git(&["config", "core.autocrlf", "true"]);
        t.write("a.txt", "one\r\ntwo\r\nthree\r\n");
        assert_eq!(t.lines(), ["Modified a.txt +1 -0"]);
    }

    #[test]
    fn test_a_text_file_that_attributes_call_binary_is_not_said_to_be_one() {
        let t = thread("minus-diff", &[("a.txt", "one\n")]);
        t.write(".gitattributes", "*.txt -diff\n");
        t.write("a.txt", "two\n");
        let file = t
            .read()
            .files
            .into_iter()
            .find(|file| file.path == "a.txt")
            .unwrap();
        assert!(!file.binary);
        assert_eq!((file.insertions, file.withheld), (None, None));
    }

    #[test]
    fn test_a_list_that_is_cut_says_so() {
        let t = thread("many", &[("a.txt", "one\n")]);
        t.write("a.txt", "two\n");
        for n in 0..50 {
            t.write(&format!("new/{n:02}.txt"), "x\n");
        }
        let read = |files, listing| {
            changes_within(
                &t.wt,
                &t.base,
                Caps {
                    files,
                    listing,
                    ..CAPS
                },
            )
            .unwrap()
        };
        assert!(!read(51, MAX_LISTING).truncated);
        let few = read(10, MAX_LISTING);
        assert_eq!((few.files.len(), few.truncated), (10, true));
        assert_eq!(
            few.files[0].path, "a.txt",
            "what git knows comes before what it does not"
        );
        let short = read(51, 200);
        assert!(short.truncated && short.files.len() < 51);
        assert!(
            short
                .files
                .iter()
                .all(|file| file.path == "a.txt" || file.path.ends_with(".txt")),
            "no half name"
        );
    }

    #[test]
    fn test_what_cannot_be_compared_says_why_and_is_never_an_empty_list() {
        let t = thread("gone", &[("a.txt", "one\n")]);
        let said = |worktree: &Path, base: &str| changes(worktree, base).unwrap_err().to_string();
        assert_eq!(said(&t.wt, &"1".repeat(40)), NO_BASE);
        assert_eq!(said(&t.wt, "--output=x"), NO_BASE);
        assert_eq!(
            said(&t.wt, "HEAD"),
            NO_BASE,
            "a name can move; a commit cannot"
        );
        assert_eq!(said(&t.repo.base().join("none"), &t.base), GONE);
        let blob = git_in(&t.wt, &["rev-parse", "HEAD:a.txt"]).stdout_trimmed();
        let object = t
            .repo
            .root()
            .join(".git/objects")
            .join(&blob[..2])
            .join(&blob[2..]);
        t.write("a.txt", "two\n");
        std::fs::rename(&object, object.with_extension("away")).unwrap();
        assert_eq!(said(&t.wt, &t.base), NOT_HERE);
        std::fs::remove_file(t.wt.join(".git")).unwrap();
        assert_eq!(said(&t.wt, &t.base), NOT_A_WORKTREE);
        // The same inside another repository: git would go up to it.
        let inner = t.repo.root().join("inner");
        std::fs::create_dir(&inner).unwrap();
        assert_eq!(said(&inner, &t.base), NOT_A_WORKTREE);
    }

    /// `git diff --raw --numstat -z` of a rename and of two names that look like
    /// the start of something else.
    #[test]
    fn test_a_listing_is_read_to_its_cut_and_no_name_is_made_up() {
        let (a, b, none) = ("a".repeat(40), "b".repeat(40), "0".repeat(40));
        let whole = format!(
            ":100644 100755 {a} {none} R090\0old.txt\0new.txt\0\
             :000000 100644 {none} {none} A\0:colon\0\
             :100644 000000 {b} {none} D\0-\t-\tdash\0\
             3\t1\t\0old.txt\0new.txt\0\
             2\t0\t:colon\0\
             -\t-\t-\t-\tdash\0"
        );
        let read = |end: usize| parse_listing(&whole.as_bytes()[..end], true).unwrap();
        let all = parse_listing(whole.as_bytes(), false).unwrap();
        assert_eq!(all, read(whole.len()));
        let short: Vec<_> = all
            .iter()
            .map(|e| {
                (
                    e.path.as_str(),
                    e.previous_path.as_deref(),
                    e.status,
                    e.counts,
                )
            })
            .collect();
        let lines = |insertions, deletions| {
            Some(Counts::Lines {
                insertions,
                deletions,
            })
        };
        assert_eq!(
            short,
            [
                (
                    "new.txt",
                    Some("old.txt"),
                    ChangeStatus::Renamed,
                    lines(3, 1)
                ),
                (":colon", None, ChangeStatus::Added, lines(2, 0)),
                (
                    "-\t-\tdash",
                    None,
                    ChangeStatus::Deleted,
                    Some(Counts::Binary)
                ),
            ]
        );
        assert_eq!(
            all[0].original,
            Some(Original {
                mode: "100644".to_owned(),
                oid: a
            })
        );
        assert_eq!(
            (all[0].mode.as_deref(), all[2].mode.as_deref()),
            (Some("100755"), None)
        );
        for end in 0..whole.len() {
            let part = read(end);
            assert!(
                part.iter()
                    .zip(&all)
                    .all(|(part, whole)| part.path == whole.path),
                "{end}"
            );
            // Only the end of a record can be the end of a whole output.
            let taken_as_whole = parse_listing(&whole.as_bytes()[..end], false);
            assert!(
                taken_as_whole.is_err() || whole[..end].ends_with('\0') || end == 0,
                "{end}"
            );
        }
    }

    /// `ENV~1` is a file of the base, and Windows' name for the ignored `.env`.
    #[cfg(windows)]
    #[test]
    fn test_a_short_name_does_not_show_the_file_that_has_it() {
        let t = thread(
            "short-name",
            &[
                ("ENV~1", "old\n"),
                ("MY-SEC~1/api.yaml", "old\n"),
                ("a~1.txt", "one\n"),
            ],
        );
        std::fs::remove_file(t.wt.join("ENV~1")).unwrap();
        std::fs::remove_dir_all(t.wt.join("MY-SEC~1")).unwrap();
        t.write(".env", "KEY=hunter2\nB=2\n");
        t.write("my-secrets-dir/api.yaml", "token=hunter2\nb: 2\n");
        t.write(".gitignore", ".env\nmy-secrets-dir\n");
        t.write("a~1.txt", "two\n");
        if !t.wt.join("ENV~1").exists() || !t.wt.join("MY-SEC~1").exists() {
            println!("skipped: this volume makes no short names");
            return;
        }
        for fscache in ["true", "false"] {
            t.repo.git(&["config", "core.fscache", fscache]);
            assert_eq!(
                t.lines(),
                [
                    "Added .gitignore +2 -0",
                    "Deleted ENV~1 +0 -1",
                    "Deleted MY-SEC~1/api.yaml +0 -1",
                    "Modified a~1.txt +1 -1",
                ],
                "fscache {fscache}"
            );
            for path in ["ENV~1", "MY-SEC~1/api.yaml"] {
                assert_eq!(body(&t.patch(path)), ["-old"], "{path}, fscache {fscache}");
            }
            assert_eq!(body(&t.patch("a~1.txt")), ["-one", "+two"]);
        }
    }

    /// Both sides changed the file, and nobody has settled it yet.
    #[test]
    fn test_an_unmerged_file_is_one_entry() {
        let t = thread("unmerged", &[("a.txt", "one\n")]);
        t.repo.write("a.txt", "theirs\n");
        t.repo.git(&["commit", "-am", "theirs"]);
        t.write("a.txt", "ours\n");
        t.commit();
        assert!(
            !cli::run(&args_in(&t.wt, &["merge", "main"]), SCAN_TIMEOUT)
                .unwrap()
                .success()
        );
        assert_eq!(t.lines(), ["Modified a.txt +5 -1"]);
        std::fs::remove_file(t.wt.join("a.txt")).unwrap();
        assert_eq!(t.lines(), ["Deleted a.txt +0 -1"]);
    }

    #[test]
    fn test_lines_are_counted_until_the_bytes_run_out() {
        let t = thread("counted", &[]);
        t.write("a.txt", "one\ntwo");
        t.write("b.txt", "\0binary");
        t.write("c.txt", "long line\n");
        t.write("d.txt", "x\n");
        let read = changes_within(
            &t.wt,
            &t.base,
            Caps {
                counted: 20,
                ..CAPS
            },
        )
        .unwrap();
        assert_eq!(
            read.files.iter().map(line).collect::<Vec<_>>(),
            [
                "Added a.txt +2 -0",
                "Added b.txt +? -?",
                "Added c.txt +? -?",
                "Added d.txt +? -?",
            ]
        );
        assert_eq!(
            read.files
                .iter()
                .map(|file| file.binary)
                .collect::<Vec<_>>(),
            [false, true, false, false]
        );
    }

    /// A patch would show the lines that went, so the size at the base counts too.
    #[test]
    fn test_a_file_that_was_too_large_is_withheld_after_it_shrank_or_went() {
        let large = "x\n".repeat(3 * 1024 * 1024);
        let t = thread("shrank", &[("gone.txt", &large), ("small.txt", &large)]);
        t.write("small.txt", "x\n");
        std::fs::remove_file(t.wt.join("gone.txt")).unwrap();
        assert_eq!(
            t.lines(),
            [
                "Deleted gone.txt +? -? (Larger Than 5 MB)",
                "Modified small.txt +? -? (Larger Than 5 MB)",
            ]
        );
    }

    #[test]
    fn test_another_repository_in_the_worktree_is_named_and_not_looked_into() {
        let t = thread("nested", &[("a.txt", "one\n")]);
        for name in ["nested", "module"] {
            std::fs::create_dir(t.wt.join(name)).unwrap();
            git_in(&t.wt.join(name), &["init", "-b", "main"]);
            t.write(&format!("{name}/in.txt"), "x\n");
        }
        let link = format!("160000,{},module", t.base);
        git_in(&t.wt, &["update-index", "--add", "--cacheinfo", &link]);
        assert_eq!(
            t.lines(),
            [
                "Added module +? -? (A Submodule, With A History Of Its Own)",
                "Added nested/ +? -? (Nested Git Repository)",
            ]
        );
    }

    /// Puts the submodules `names`, all at the commit `at`, into the index.
    fn add_submodules(t: &Thread, at: &str, names: &[&str]) {
        for name in names {
            let link = format!("160000,{at},{name}");
            git_in(&t.wt, &["update-index", "--add", "--cacheinfo", &link]);
        }
    }

    /// What the answer names as not compared, as `path (why)`. By its JSON, which
    /// is what a client gets.
    fn not_compared(t: &Thread) -> Vec<String> {
        let read = serde_json::to_value(t.read()).unwrap();
        let named = read["notCompared"].as_array().cloned().unwrap_or_default();
        let text = |it: &serde_json::Value, key: &str| it[key].as_str().unwrap().to_owned();
        named
            .iter()
            .map(|it| format!("{} ({})", text(it, "path"), text(it, "why")))
            .collect()
    }

    /// Whether a submodule's folder is at the commit that the index says is not
    /// known, and so it is said. What the index itself says is still compared.
    #[test]
    fn test_a_submodule_whose_folder_is_not_compared_is_named() {
        const WHY: &str = "(A Submodule, With A History Of Its Own)";
        let mut t = thread("modules", &[("a.txt", "one\n")]);
        let first = t.base.clone();
        let names = [
            "at-another",
            "empty",
            "file",
            "gone",
            "link",
            "moved",
            "removed",
            "unmerged",
        ];
        add_submodules(&t, &first, &names);
        git_in(&t.wt, &["commit", "-m", "submodules"]);
        t.base = git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();

        for name in ["at-another", "moved", "new", "unmerged", "unmerged-new"] {
            let folder = t.wt.join(name);
            std::fs::create_dir(&folder).unwrap();
            git_in(&folder, &["init", "-b", "main"]);
            t.write(&format!("{name}/in.txt"), "x\n");
        }
        std::fs::create_dir(t.wt.join("empty")).unwrap();
        t.write("file", "one\n");
        std::fs::create_dir_all(t.wt.join("folder/sub")).unwrap();
        git_in(&t.wt.join("folder/sub"), &["init", "-b", "main"]);
        t.write("folder/sub/in.txt", "x\n");
        link_dir(&t.wt.join("folder"), &t.wt.join("link"));
        add_submodules(&t, &t.base, &["moved", "new"]);
        git_in(&t.wt, &["update-index", "--force-remove", "removed"]);
        let nothing = format!("0 {} 0\tunmerged\n", "0".repeat(40));
        let sides = [
            "1\tunmerged",
            "2\tunmerged",
            "3\tunmerged",
            "2\tunmerged-new",
        ];
        let sides = sides.map(|side| format!("160000 {first} {side}\n"));
        let list = [nothing, sides.concat()].concat();
        let add = args_in(&t.wt, &["update-index", "--index-info"]);
        let added = cli::run_with_stdin(&add, list.as_bytes(), READ_TIMEOUT).unwrap();
        assert!(added.success(), "{}", added.stderr);

        assert_eq!(
            t.lines(),
            [
                format!("Modified file +? -? {WHY}"),
                "Added folder/sub/ +? -? (Nested Git Repository)".to_owned(),
                format!("Deleted gone +? -? {WHY}"),
                format!("Modified link +? -? {WHY}"),
                format!("Modified moved +? -? {WHY}"),
                format!("Added new +? -? {WHY}"),
                format!("Deleted removed +? -? {WHY}"),
                format!("Modified unmerged +? -? {WHY}"),
                format!("Added unmerged-new +? -? {WHY}"),
            ]
        );
        assert_eq!(
            not_compared(&t),
            ["at-another", "moved", "new", "unmerged", "unmerged-new"]
                .map(|name| format!("{name} {WHY}"))
        );
        let reason = "Not Shown: A Submodule, With A History Of Its Own.";
        for path in ["at-another", "file", "gone", "link", "moved", "unmerged"] {
            assert_eq!(t.refusal(path), reason, "{path}");
        }
        assert_eq!(t.refusal("empty"), UNCHANGED);
        assert_eq!(t.refusal("at-another/in.txt"), reason, "what is in it");
        assert_eq!(t.refusal("at-another.txt"), UNCHANGED);
    }

    /// The list of what was not compared has an end too, and says so by itself.
    #[test]
    fn test_more_submodules_than_are_named_are_no_whole_answer() {
        let mut t = thread("many-modules", &[]);
        add_submodules(&t, &t.base, &["a", "b", "c"]);
        git_in(&t.wt, &["commit", "-m", "submodules"]);
        t.base = git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        for name in ["a", "b", "c"] {
            t.write(&format!("{name}/in.txt"), "x\n");
        }
        for (files, is_cut) in [(3, false), (2, true)] {
            let caps = Caps { files, ..CAPS };
            let read = changes_within(&t.wt, &t.base, caps).unwrap();
            assert_eq!(read.files, []);
            assert_eq!(read.not_compared.len(), files);
            assert_eq!(read.truncated, is_cut, "{files}");
        }
    }

    /// An ignore file hides from git's list what stands where a submodule was,
    /// and the submodule is not just gone.
    #[test]
    fn test_an_ignored_file_in_the_place_of_a_submodule_is_a_change() {
        let mut t = thread("module-ignored", &[(".gitignore", "sub\n")]);
        add_submodules(&t, &t.base, &["sub"]);
        git_in(&t.wt, &["commit", "-m", "a submodule"]);
        t.base = git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        t.write("sub", "a file\n");
        let status = git_in(&t.wt, &["status", "--porcelain"]);
        assert_eq!(status.stdout_trimmed(), "T sub", "the control");
        let modified = "Modified sub +? -? (A Submodule, With A History Of Its Own)";
        assert_eq!(t.lines(), [modified]);
        // Also when git has no time to list anything.
        let untracked = Duration::ZERO;
        let read = changes_within(&t.wt, &t.base, Caps { untracked, ..CAPS }).unwrap();
        assert_eq!(read.files.iter().map(line).collect::<Vec<_>>(), [modified]);
        assert!(read.truncated);
    }

    /// A sparse checkout has no folder for a submodule outside its cone, and
    /// that is no deletion.
    #[test]
    fn test_a_submodule_that_a_sparse_checkout_leaves_out_is_no_change() {
        for cone in ["--cone", "--no-cone"] {
            let mut t = thread("module-sparse", &[("top/a.txt", "one\n")]);
            add_submodules(&t, &t.base, &["vendor/lib"]);
            git_in(&t.wt, &["commit", "-m", "a submodule"]);
            t.base = git_in(&t.wt, &["rev-parse", "HEAD"]).stdout_trimmed();
            let gone = "Deleted vendor/lib +? -? (A Submodule, With A History Of Its Own)";
            assert_eq!(t.lines(), [gone], "the control: {cone}");

            git_in(&t.wt, &["sparse-checkout", "set", cone, "top"]);
            let said = git_in(&t.wt, &["ls-files", "-v", "vendor"]).stdout_trimmed();
            assert_eq!(said, "S vendor/lib", "{cone}");
            let nothing: [&str; 0] = [];
            assert_eq!(t.lines(), nothing, "{cone}");
            assert_eq!(not_compared(&t), nothing, "{cone}");

            // What the index has for it is compared all the same.
            let other = format!("160000,{},vendor/lib", t.base);
            git_in(&t.wt, &["update-index", "--cacheinfo", &other]);
            git_in(&t.wt, &["update-index", "--skip-worktree", "vendor/lib"]);
            let moved = "Modified vendor/lib +? -? (A Submodule, With A History Of Its Own)";
            assert_eq!(t.lines(), [moved], "{cone}");

            // Something stands in its place or above it, whatever the marks say.
            t.write("vendor/lib", "a file\n");
            assert_eq!(t.lines(), [moved], "{cone}");
            std::fs::remove_dir_all(t.wt.join("vendor")).unwrap();
            link_dir(&t.repo.root().join("top"), &t.wt.join("vendor"));
            let lines = t.lines();
            let behind = "Deleted vendor/lib +? -? (Behind A Link, Which Is Not Followed)";
            assert!(lines.contains(&behind.to_owned()), "{cone}: {lines:?}");
        }
    }

    /// Git looks for the attributes of what the base has where the names lead.
    #[test]
    fn test_a_base_with_a_name_that_no_index_may_have_is_not_compared() {
        for odd in ["..", "."] {
            let mut t = thread("odd-base", &[("a.txt", "one\n")]);
            let tree = git_in(&t.wt, &["rev-parse", "HEAD^{tree}"]).stdout_trimmed();
            let make = args_in(&t.wt, &["mktree"]);
            let list = format!("040000 tree {tree}\t{odd}\n");
            let made = cli::run_with_stdin(&make, list.as_bytes(), READ_TIMEOUT).unwrap();
            assert!(made.success(), "{}", made.stderr);
            let commit = ["commit-tree", "-m", "odd", &made.stdout_trimmed()];
            t.base = git_in(&t.wt, &commit).stdout_trimmed();
            let why = changes(&t.wt, &t.base).unwrap_err().to_string();
            assert!(why.contains("the commit this thread began at"), "{why}");
            assert!(why.contains(&format!("{odd}/README.md")), "{why}");
            assert!(file_diff(&t.wt, &t.base, Path::new("a.txt")).is_err());
        }
    }

    /// On Windows git takes a junction to a repository for the repository.
    #[test]
    fn test_a_link_to_a_repository_is_a_link() {
        let t = thread("link-to-repository", &[]);
        let out = t.repo.base().join("out");
        std::fs::create_dir(&out).unwrap();
        git_in(&out, &["init", "-b", "main"]);
        write_file(&out, "in.txt", "x\n");
        link_dir(&out, &t.wt.join("link"));
        assert_eq!(t.lines(), ["Added link +1 -0"]);
    }

    /// A folder with a repository stands where a file was.
    #[test]
    fn test_a_file_that_became_a_repository_is_gone_and_the_repository_is_named() {
        let t = thread("became", &[("a", "one\n"), ("b.txt", "one\n")]);
        std::fs::remove_file(t.wt.join("a")).unwrap();
        std::fs::create_dir(t.wt.join("a")).unwrap();
        git_in(&t.wt.join("a"), &["init", "-b", "main"]);
        t.write("a/in.txt", "x\n");
        assert_eq!(
            t.lines(),
            ["Deleted a +0 -1", "Added a/ +? -? (Nested Git Repository)",]
        );
        assert_eq!(body(&t.patch("a")), ["-one"]);
        assert_eq!(not_compared(&t), [""; 0]);
    }

    impl Thread {
        fn patch(&self, path: &str) -> String {
            let diff = file_diff(&self.wt, &self.base, Path::new(path)).unwrap();
            assert!(!diff.truncated);
            diff.patch
        }
        fn refusal(&self, path: &str) -> String {
            file_diff(&self.wt, &self.base, Path::new(path))
                .unwrap_err()
                .to_string()
        }
    }
    /// The changed lines of a patch, without its header.
    fn body(patch: &str) -> Vec<&str> {
        patch
            .lines()
            .skip_while(|line| !line.starts_with("@@"))
            .skip(1)
            .collect()
    }

    #[test]
    fn test_a_patch_for_each_kind_of_change() {
        let t = thread(
            "patch",
            &[
                ("a.txt", "one\ntwo\n"),
                ("gone.txt", "x\n"),
                ("old.txt", TEN),
            ],
        );
        t.write("a.txt", "one\n2\n");
        std::fs::rename(t.wt.join("old.txt"), t.wt.join("new.txt")).unwrap();
        write_file(&t.wt, "new.txt", &format!("{TEN}11\n"));
        t.commit();
        std::fs::remove_file(t.wt.join("gone.txt")).unwrap();
        t.write("--output=x", "dash\n");
        t.write("[x].txt", "glob\n");
        assert_eq!(body(&t.patch("a.txt")), [" one", "-two", "+2"]);
        assert_eq!(body(&t.patch("gone.txt")), ["-x"]);
        let renamed = t.patch("new.txt");
        assert!(
            renamed.contains("rename from old.txt\nrename to new.txt\n"),
            "{renamed}"
        );
        assert!(renamed.ends_with("+11\n"));
        assert_eq!(body(&t.patch("--output=x")), ["+dash"]);
        assert_eq!(body(&t.patch("[x].txt")), ["+glob"]);
        assert!(!t.wt.join("x").exists(), "a name is never an option");
        assert_eq!(t.refusal("README.md"), UNCHANGED);
        assert_eq!(t.refusal("none.txt"), UNCHANGED);
        assert_eq!(
            t.refusal("old.txt"),
            UNCHANGED,
            "the old name is part of the new one's patch"
        );
    }

    #[test]
    fn test_a_denied_file_gives_no_text_from_either_side() {
        let t = thread(
            "denied-patch",
            &[
                (".env", "KEY=hunter2\n"),
                ("id_rsa", &format!("{TEN}hunter2\n")),
                ("x.pem", "hunter2\n"),
            ],
        );
        t.write(".env", "KEY=hunter3\n");
        std::fs::rename(t.wt.join("id_rsa"), t.wt.join("notes.txt")).unwrap();
        std::fs::remove_file(t.wt.join("x.pem")).unwrap();
        t.commit();
        for path in [".env", "notes.txt", "x.pem"] {
            assert_eq!(
                t.refusal(path),
                "Not Shown: Looks Like A Credential.",
                "{path}"
            );
        }

        let t = thread("moved-patch", &[("id_rsa", TEN)]);
        std::fs::rename(t.wt.join("id_rsa"), t.wt.join("notes.txt")).unwrap();
        t.write("notes.txt", &format!("{TEN}hunter2\n"));
        t.write("new.txt", "new\n");
        assert_eq!(
            t.refusal("notes.txt"),
            "Not Shown: Looks Like A Credential.",
            "moved and not committed"
        );
        let unsure =
            file_diff_within(&t.wt, &t.base, "notes.txt", Caps { renames: 1, ..CAPS }).unwrap_err();
        assert_eq!(
            unsure.to_string(),
            "Not Shown: Too Many Files Changed To Rule Out A Renamed Credential."
        );
        assert_eq!(body(&t.patch("new.txt")), ["+new"]);
    }

    /// Windows finds a file under its short name and in any case. The list names it in one way.
    #[test]
    fn test_another_spelling_of_a_name_finds_nothing() {
        let t = thread("spelled", &[]);
        for name in [
            ".cargo/credentials",
            "my-secrets-dir/api.yaml",
            "Dir/a.txt",
            "ignored-dir/a.txt",
        ] {
            t.write(name, "token=hunter2\n");
        }
        t.write(".gitignore", "ignored-dir\n");
        for path in [
            "CARGO~1/credentials",
            "MY-SEC~1/api.yaml",
            "MY-SECRETS-DIR/api.yaml",
            "dir/a.txt",
            "IGNORE~1/a.txt",
            "ignored-dir/a.txt",
        ] {
            assert_eq!(t.refusal(path), UNCHANGED, "{path}");
        }
        assert_eq!(body(&t.patch("Dir/a.txt")), ["+token=hunter2"]);
    }

    /// What stands there now is not in the list, so it is not in the patch.
    #[test]
    fn test_the_patch_of_a_deleted_file_is_its_old_text_whatever_took_its_place() {
        let t = thread("replaced", &[("util", "one\n"), ("local.cfg", "old\n")]);
        std::fs::remove_file(t.wt.join("util")).unwrap();
        t.write("util/x", "two\n");
        git_in(&t.wt, &["rm", "--cached", "local.cfg"]);
        t.write(".gitignore", "local.cfg\n");
        t.write("local.cfg", "new\n");
        assert_eq!(
            t.lines(),
            [
                "Added .gitignore +1 -0",
                "Deleted local.cfg +0 -1",
                "Deleted util +0 -1",
                "Added util/x +1 -0",
            ]
        );
        assert_eq!(body(&t.patch("util")), ["-one"]);
        assert_eq!(body(&t.patch("local.cfg")), ["-old"]);
        assert_eq!(body(&t.patch("util/x")), ["+two"]);
    }

    #[test]
    fn test_a_file_in_the_place_of_a_directory_shows_nothing_of_what_was_in_it() {
        let t = thread(
            "took-place",
            &[("conf/.env", "KEY=hunter2\n"), ("conf/a.txt", "one\n")],
        );
        std::fs::remove_dir_all(t.wt.join("conf")).unwrap();
        t.write("conf", "plain\n");
        let patch = t.patch("conf");
        assert_eq!(patch.matches("diff --git").count(), 1, "{patch}");
        assert_eq!(body(&patch), ["+plain"]);
        t.commit();
        assert_eq!(t.patch("conf"), patch);
    }

    #[test]
    fn test_a_file_behind_the_end_of_the_listing_is_not_called_unchanged() {
        let t = thread("past-the-cut", &[]);
        for n in 0..50 {
            t.write(&format!("new/{n:02}.txt"), "x\n");
        }
        let ask = |path: &str, listing| {
            file_diff_within(&t.wt, &t.base, path, Caps { listing, ..CAPS })
                .map_or_else(|error| error.to_string(), |diff| diff.patch)
        };
        assert_eq!(ask("new/49.txt", 200), NOT_FOUND);
        assert!(ask("new/00.txt", 200).ends_with("+x\n"));
        assert!(ask("new/49.txt", MAX_LISTING).ends_with("+x\n"));
        assert_eq!(ask("none.txt", MAX_LISTING), UNCHANGED);
    }

    #[test]
    fn test_no_path_leads_out_of_the_worktree() {
        let t = thread("no-way-out", &[("dir/in.txt", "in\n")]);
        let out = t.repo.base().join("out");
        write_file(&out, "in.txt", "outside\n");
        write_file(&out, "s.txt", "outside\n");
        link_dir(&out, &t.wt.join("away"));
        std::fs::remove_dir_all(t.wt.join("dir")).unwrap();
        link_dir(&out, &t.wt.join("dir"));
        let absolute = out.join("s.txt").display().to_string();
        for path in [
            "../out/s.txt",
            "away/s.txt",
            "away/../../out/s.txt",
            ".git",
            ".git/config",
            "",
            ".",
            absolute.as_str(),
        ] {
            assert_eq!(
                t.refusal(path),
                UNCHANGED,
                "{path:?}: git is not asked, so its own words are not here"
            );
        }
        assert_eq!(
            t.refusal("dir/in.txt"),
            "Not Shown: Behind A Link, Which Is Not Followed."
        );
    }

    /// Listed as a file, then swapped for a link before it was asked for.
    #[cfg(unix)]
    #[test]
    fn test_a_file_that_became_a_link_shows_where_it_points_and_not_what_is_there() {
        let t = thread("swapped", &[("a.txt", "one\n")]);
        t.write("a.txt", "two\n");
        assert_eq!(t.lines(), ["Modified a.txt +1 -1"]);
        write_file(t.repo.base(), "out/s.txt", "outside\n");
        std::fs::remove_file(t.wt.join("a.txt")).unwrap();
        std::os::unix::fs::symlink("../out/s.txt", t.wt.join("a.txt")).unwrap();
        let patch = t.patch("a.txt");
        assert!(
            patch.contains("+../out/s.txt") && !patch.contains("outside"),
            "{patch}"
        );
    }

    #[test]
    fn test_a_patch_runs_nothing_and_leaves_nothing() {
        let t = thread("hostile-patch", &[("a.txt", "one\n")]);
        let marker = arm(&t.repo, &t.wt);
        t.write("a.txt", "control\n");
        cli::run(&args_in(&t.wt, &["diff", &t.base]), SCAN_TIMEOUT).unwrap();
        assert!(marker.exists(), "the traps are armed");
        std::fs::remove_file(&marker).unwrap();
        t.write("a.txt", "two\n");
        let before = bytes_below(t.repo.base());
        assert_eq!(body(&t.patch("a.txt")), ["-one", "+two"]);
        assert!(
            !marker.exists(),
            "{}",
            std::fs::read_to_string(&marker).unwrap_or_default()
        );
        assert_eq!(
            bytes_below(t.repo.base()),
            before,
            "no object was written into the repository"
        );
    }

    #[test]
    fn test_line_ends_and_attributes_say_no_more_than_the_list() {
        let t = thread("patch-attributes", &[("a.txt", "one\ntwo\n")]);
        t.repo.git(&["config", "core.autocrlf", "true"]);
        t.write("a.txt", "one\r\ntwo\r\nthree\r\n");
        assert_eq!(body(&t.patch("a.txt")), [" one", " two", "+three"]);
        t.write(".gitattributes", "*.txt -diff\n");
        assert_eq!(
            body(&t.patch("a.txt")),
            [" one", " two", "+three"],
            "an attribute hides no text"
        );
        t.write("b.txt", "\0\u{1}\n");
        assert!(t.patch("b.txt").contains("Binary files"));

        // Committed with CRLF: git leaves such a file's line ends alone, unless an attribute says `text`.
        let t = thread("patch-crlf", &[("a.txt", "one\r\ntwo\r\n")]);
        t.repo.git(&["config", "core.autocrlf", "true"]);
        t.write("a.txt", "one\r\n2\r\n");
        assert_eq!(t.lines(), ["Modified a.txt +1 -1"]);
        assert_eq!(body(&t.patch("a.txt")), [" one", "-two", "+2"]);
        t.write(".gitattributes", "* text=auto\n");
        assert_eq!(body(&t.patch("a.txt")), [" one", "-two", "+2"]);
        t.write(".gitattributes", "* text\n");
        assert_eq!(
            body(&t.patch("a.txt")),
            ["-one", "-two", "+one", "+2"],
            "as the list counts it: +2 -2"
        );
    }

    #[test]
    fn test_a_long_patch_is_cut_after_a_line_and_says_so() {
        let t = thread("long-patch", &[]);
        t.write("a.txt", &"€€€€\n".repeat(1000));
        let whole = t.patch("a.txt");
        for (bytes, lines) in [
            (500, usize::MAX),
            (usize::MAX, 20),
            (whole.len() - 1, usize::MAX),
        ] {
            let caps = Caps {
                patch: bytes,
                patch_lines: lines,
                ..CAPS
            };
            let cut = file_diff_within(&t.wt, &t.base, "a.txt", caps).unwrap();
            assert!(
                cut.truncated && cut.patch.ends_with('\n'),
                "{bytes} {lines}"
            );
            assert!(whole.starts_with(&cut.patch) && cut.patch.len() <= bytes);
            assert!(cut.patch.lines().count() <= lines);
        }
        t.write("b.txt", &"x".repeat(MAX_PATCH + 1));
        let one_line = file_diff(&t.wt, &t.base, Path::new("b.txt")).unwrap();
        assert!(one_line.truncated && one_line.patch.starts_with("diff --git"));
    }

    /// The rest of what the list calls modified.
    #[test]
    fn test_a_patch_of_what_the_index_does_not_agree_with() {
        let t = thread("patch-index", &[("a.txt", "one\n"), ("b.txt", "one\n")]);
        git_in(&t.wt, &["rm", "--cached", "a.txt"]);
        t.write("a.txt", "two\n");
        assert_eq!(
            body(&t.patch("a.txt")),
            ["-one", "+two"],
            "it left the index"
        );
        t.repo.write("b.txt", "theirs\n");
        t.repo.git(&["commit", "-am", "theirs"]);
        t.write("b.txt", "ours\n");
        git_in(&t.wt, &["commit", "-am", "ours"]);
        assert!(
            !cli::run(&args_in(&t.wt, &["merge", "main"]), SCAN_TIMEOUT)
                .unwrap()
                .success()
        );
        let unmerged = t.patch("b.txt");
        assert!(
            unmerged.contains("+ours\n") && unmerged.contains("+theirs\n"),
            "{unmerged}"
        );
    }

    #[test]
    fn test_what_is_no_file_or_not_ours_to_show_says_so() {
        let t = thread("patch-refused", &[("a.txt", "one\n"), ("b.lfs", "one\n")]);
        t.write(".gitattributes", "*.lfs filter=big\n");
        t.write("b.lfs", "two\n");
        assert_eq!(
            t.refusal("b.lfs"),
            "Not Shown: Kept By A Git Filter, Which Is Not Run Here."
        );
    }

    #[test]
    fn test_what_is_in_another_repository_is_refused_for_the_reason_of_the_list() {
        let t = thread("patch-nested", &[("a.txt", "one\n")]);
        std::fs::create_dir_all(t.wt.join("nested/deep")).unwrap();
        git_in(&t.wt.join("nested"), &["init"]);
        t.write("nested/in.txt", "x\n");
        t.write("nested/deep/in.txt", "x\n");
        t.write("nested.txt", "x\n");
        assert_eq!(
            t.lines(),
            [
                "Added nested.txt +1 -0",
                "Added nested/ +? -? (Nested Git Repository)",
            ]
        );
        for path in [
            "nested/",
            "nested",
            "nested/in.txt",
            "nested/deep/in.txt",
            "nested/deep",
            "nested/none.txt",
        ] {
            assert_eq!(
                t.refusal(path),
                "Not Shown: Nested Git Repository.",
                "{path}"
            );
        }
        assert_eq!(body(&t.patch("nested.txt")), ["+x"]);
        for path in ["nested-not", "nested-not/in.txt", "deep/in.txt"] {
            assert_eq!(t.refusal(path), UNCHANGED, "{path}");
        }
    }
}
