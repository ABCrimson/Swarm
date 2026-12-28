//! A git directory of our own, in which git can be asked about a worktree
//! without obeying its repository.
//!
//! A read of what a thread changed keeps five promises, for the list as for a
//! patch:
//!
//! 1. Nothing of the repository is run.
//! 2. No file outside the worktree is read or told.
//! 3. No other machine is contacted.
//! 4. What was not compared is said, and never told as unchanged.
//! 5. The answer, which may be an error, comes within the limits of time and
//!    memory that are set here, in [`super::changes`] and in [`super::cli`].
//!
//! They hold for every state of the worktree, of the index, of the refs and of
//! the repository's own configuration, but for what the end of this text names.
//! And they hold for every object store in which one name stands for one object,
//! whatever is missing from it. One in which a name stands for two different
//! objects is a forgery that git itself never notices: it takes the object that it
//! comes to first, which need not be the same one the next time, and does not
//! check it against its name. The ways to use one that are known are closed, and
//! beyond them nothing is promised.
//!
//! The repository of a thread is an agent's, and a plain `git diff` in it runs
//! what its configuration names: it runs the clean filter and `core.fsmonitor`,
//! and it writes the index, even with `GIT_OPTIONAL_LOCKS=0`, `--no-ext-diff`
//! and `--no-textconv`. So each read makes a private directory in the system's
//! temp directory, with its own configuration, a copy of the worktree's index
//! and the repository's objects behind it, and git runs there
//! ([`Sealed::run`]). The repository itself is asked only where it is
//! ([`locate`]) and three things more ([`ask`]): its `HEAD`, its object format
//! and a few settings. None of these questions starts a program, and none loads
//! the index there. Loading it can: in a partial clone git fetches an object
//! that is missing, by a program that the configuration names, and a sparse
//! index that is loaded in full needs trees. So the shared part of a split index
//! is found in the copy ([`index_file`]) and not asked for. As a second lock the
//! three questions and every run in the private directory are told to fetch
//! nothing ([`NO_FETCH`]).
//!
//! Four doors stay shut that a configuration alone does not shut:
//!
//! - To compare a submodule git opens the `.git` in its folder and goes where
//!   that leads, on Windows also to another machine, which is offered the user's
//!   login. No option of `git diff` stops it. So every submodule of the copied
//!   index is marked "assume unchanged" ([`Sealed::settle`]), and git is told not
//!   to look at one when it refreshes that index, before the marks are there.
//!   "Skip worktree" would not do: git takes it away from what is on the disk,
//!   because the private configuration says `core.sparseCheckout`. Which folders
//!   were not compared, [`Sealed::submodules`] says. Every other entry
//!   loses "assume unchanged", which would hide that its file is gone.
//! - Git looks for a repository in other folders too: in one that stands where
//!   the index has a file, which is why such an entry is taken out of the copy,
//!   and in one that it does not know. There it does not look for the shared
//!   directory that the repository names, because `GIT_COMMON_DIR` names ours.
//!   On Windows a git before 2.55 goes where the folder's `.git` file leads, so it
//!   is not asked for what it does not know ([`may_list_others`]).
//! - For a submodule that is checked out, `git diff` starts `git status` in it,
//!   which obeys the submodule's own configuration. `.gitmodules` can ask for
//!   it against `diff.ignoreSubmodules`, so [`Sealed::run`] gives every `diff`
//!   `--ignore-submodules=dirty`, also for one that was not marked.
//! - What git writes goes into the private directory. But an object that one of
//!   its object directories has is not written, and gets the time of now instead,
//!   it or the pack that it is in, in the repository too. `hash-object -w` stores
//!   only what is not there, and `write-tree` does not see the repository's
//!   objects. When git loads a sparse index it writes trees unasked. So the time
//!   of an object or of a pack of the repository can change, and its content does
//!   not.
//! - A crash or a kill leaves the private directory behind, with a copy of the
//!   index and perhaps a file's content. Every read removes the ones that are
//!   over an hour old ([`sweep`]).
//!
//! Git does not check the names in an index that it loads, and compares the
//! files that they lead to, on Windows also those of another machine. So an
//! index with a name that leads out of the worktree, or that git itself would
//! write another way, is refused before git sees it ([`index_file`]). And git
//! follows a link that stands where a directory was: it looks for the directory's
//! files behind it, and for its attributes. So a name that such a link leads away
//! from the worktree is taken out of the copy before git compares it
//! ([`Sealed::leave_out`]), and what the commit has there is kept out of every
//! `diff` ([`Sealed::keep_away`]).
//!
//! Windows has no name for bytes that are not UTF-8, and git makes one up and
//! follows that. So there an entry with such a name is taken out of the copy
//! too, and [`Sealed::nameless`] says which.
//!
//! The copy goes without the index's list of trees. Git takes a directory that
//! it lists for unchanged, whatever its entries say.
//!
//! A few small objects can stand for more than git has memory for, and it holds
//! what it reads whole. A tree can hold another one a hundred times, and that one
//! the next: six of them make a folder of 10^12 files. So before git gets a tree
//! to write out, it lists the names below it ([`Sealed::names_below`]), which
//! takes it almost no memory, and is stopped when they are too many. That is so
//! for the folders of a sparse index ([`Sealed::unfold`]) and for the base
//! ([`super::changes`]). An object can be a short description of a very large
//! one, so git may allocate only so much in one piece (`GIT_ALLOC_LIMIT`).
//!
//! In a store with two objects of one name, the tree that git lists for the count
//! can be another one than the tree that it expands or compares after it. Three
//! ways to that are closed. The type that git gives for a name decides nothing
//! ([`Sealed::unfold`]). Git comes to the packs in another order once it has looked
//! for an object that is missing, so a folder of the index whose tree is missing is
//! taken out of the copy without git ([`Sealed::cut_entries`]). And in another
//! order once it has read a file's object, so it reads none while it walks through
//! the base ([`Sealed::take_the_time_away`]). The count is not the last word all the same:
//! whatever git reads, it gets only so much memory altogether ([`super::cli`]).
//!
//! Nobody can say which files the index has in a folder whose tree is missing.
//! [`Sealed::unheld`] says which folders these are, and git takes what the base
//! has in one for deleted.
//!
//! A file of the worktree can be too large for one piece as well. Git needs it
//! whole when it has to convert its line ends, and gives up otherwise, with every
//! other file untold. So such files are taken out of the copy then, and
//! [`Sealed::too_large`] says which.
//!
//! What this does not cover:
//!
//! - Git goes to wherever the repository's own files lead it, also to another
//!   machine, as every git command there does: the worktree's `.git` file, the
//!   `commondir` of its git directory, `objects/info/alternates` and those of the
//!   alternates, the files that its configuration includes and that these include
//!   (`include.path`, `includeIf.<condition>.path`), the worktree and the storage
//!   of references that it names (`core.worktree`, `extensions.refStorage`), and a
//!   link in the place of any of them.
//! - Git believes the repository's objects, and so does a read. Git checks that a
//!   commit and its first tree are what their names say, and not the trees below.
//!   An object that was overwritten can hide a change.
//! - A file that has the size and the times that the index has for it is as the
//!   index has it: git opens it only when it is as new as the index, or when its
//!   time has not come yet ([`copy_aged`]).
//! - A file or a submodule that is not on the disk is what the index has for it,
//!   and is not gone, when the index marks it "skip worktree" or the patterns of a
//!   sparse checkout leave it out ([`sparse`]).
//! - A symbolic link in the worktree can lead to a directory of another machine.
//!   Windows lets not everybody make one. Git goes through it for the repository
//!   of a folder that it does not know, when the `.git` there is one or names a
//!   path through one.
//! - Git can be kept at work for as long as a read may last: by thousands of
//!   files that it compares to find a renamed one, or by folders without a file
//!   that hold one another.
//!   Outside Linux it can have more than its memory for the moment until it is
//!   looked at again.
//! - What is told of a file is what it was at some moment of the read. One that
//!   changes after the refresh and has its old size and times again is told by the
//!   next read. On Linux git may compare no more than the seconds of a time.
//! - Something that runs at the same time can swap a directory for a link while
//!   git runs, or put a folder with a `.git` in the place of a file between the
//!   refresh and a later run, which then goes there.
//! - On Windows git goes through a junction as through a directory. A patch of
//!   git's own can then show a file that is outside the worktree, so a reader
//!   shows none of a path that [`super::inside`] does not let it look at.
//! - An index that is damaged where [`index_file`] does not look, as in its
//!   untracked cache, can make git crash. That is an error of the read; the
//!   crash is the git process's and not this one's.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fmt::Display;
use std::fs::{self, DirBuilder, File, FileType};
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use uuid::Uuid;

use super::cli::{
    self, Bounded, Bounds, Each, Env, GitCapability, GitOutput, READ_TIMEOUT, SCAN_TIMEOUT, args_in,
};
use super::index_file::{
    self, ASSUME_VALID, Entry, MAX_HELD, MAX_PATH, MAX_WRITTEN, Room, hexadecimal, wrong_name,
};
use super::inside::{self, Blocked, Found, Known, Way, open_regular, read_at_most};
use super::repo::{self, Location};
use super::sparse;
use crate::error::AppError;

/// What a person reads when the folder of a thread is no worktree any more.
pub(super) const NOT_A_WORKTREE: &str =
    "This Thread's Folder Is No Longer A Git Worktree, So Its Files Cannot Be Compared.";

/// What a person reads when git would have to hold more names than it may.
pub(super) const TOO_MANY: &str =
    "This Thread's Repository Stands For Too Many Files, So They Cannot Be Compared.";

/// The largest index that is copied, and the largest shared part of one.
const MAX_INDEX: u64 = 512 * 1024 * 1024;

/// How much of an index is copied between two looks at the clock.
const COPY_PIECE: u64 = 1024 * 1024;

/// The most that git may allocate in one piece, beside what it needs for the
/// index: an object of the repository, or a file of the worktree. A few
/// kilobytes can stand for an object of any size.
pub(super) const MAX_PIECE: u64 = 256 * 1024 * 1024;

/// How many times its own size git may allocate for the index in one piece. It
/// takes a third more than the size of one in version 2, and in version 4 an
/// entry is shorter.
const INDEX_IN_MEMORY: u64 = 4;

/// The largest `info/exclude` and `info/attributes` that are copied.
const MAX_INFO: u64 = 1024 * 1024;

/// The most that the repository may say to one question of [`ask`].
const MAX_ANSWER: usize = 1024 * 1024;

/// The most that the refresh of the index may say: it names every file that
/// differs from the index.
const MAX_REFRESH: usize = 64 * 1024 * 1024;

/// What the refresh says after the path of a file that differs, or that is
/// unmerged.
const REFRESH_SAYS: [&[u8]; 2] = [b": needs update", b": needs merge"];

/// The first git that lists what it does not know without going where the `.git`
/// file of an unknown folder leads, on Windows also to another machine. It does go
/// there when `safe.directory` allows it, which a run of [`Sealed`] never reads.
const LISTS_IN_PLACE: (u32, u32, u32) = (2, 55, 0);

/// For a run that loads the index and is to look for no file of it. With the
/// setting git would look for every skipped one.
const UNSEEN: [&str; 2] = ["-c", "core.sparseCheckout=false"];

/// The most that `git update-index` may write where it has nothing to say.
const MAX_SILENCE: usize = 1024;

/// The most that git may say of one object: its name.
const MAX_OBJECT_NAME: usize = 1024;

/// Keeps git from fetching a missing object, which starts a program that the
/// repository names. Each of the two is enough where git knows it: an old git
/// does not know the first, and the second allows no protocol but one that does
/// not exist, whatever `protocol.<name>.allow` says in a configuration.
const NO_FETCH: [(&str, &str); 2] = [("GIT_NO_LAZY_FETCH", "1"), ("GIT_ALLOW_PROTOCOL", "none")];

/// How the private directories are named, so that [`sweep`] knows them.
const PREFIX: &str = "swarm-read-";

/// The age at which a private directory was left behind: no read lasts it.
const LEFT_BEHIND: Duration = Duration::from_hours(1);

/// The settings that are carried over from the user's and the repository's
/// configuration, as git lists them and as they are written. Each says how
/// files are compared, and none names a program.
const CARRIED: [(&str, &str, Kind); 7] = [
    ("core.autocrlf", "autocrlf", Kind::AutoCrlf),
    ("core.eol", "eol", Kind::Eol),
    ("core.excludesfile", "excludesFile", Kind::UsersPath),
    ("core.filemode", "fileMode", Kind::Switch),
    ("core.ignorecase", "ignoreCase", Kind::Switch),
    ("core.precomposeunicode", "precomposeUnicode", Kind::Switch),
    ("core.symlinks", "symlinks", Kind::Switch),
];

/// [`CARRIED`]'s keys, as `git config --get-regexp` takes them.
const CARRIED_KEYS: &str =
    r"^core\.(autocrlf|eol|filemode|symlinks|ignorecase|precomposeunicode|excludesfile)$";

/// What a carried setting may say.
#[derive(Clone, Copy)]
enum Kind {
    /// `true` or `false`.
    Switch,
    /// A switch, or `input`.
    AutoCrlf,
    /// `lf`, `crlf` or `native`.
    Eol,
    /// A file, and only one that the user or the system names.
    UsersPath,
}

impl Kind {
    /// `value`, found in `scope`, as it is written, or `None` to leave it out.
    fn accept(self, scope: &[u8], value: &str) -> Option<String> {
        let lower = value.to_ascii_lowercase();
        let switch = || match lower.as_str() {
            "true" | "yes" | "on" | "1" => Some("true".to_owned()),
            "false" | "no" | "off" | "0" | "" => Some("false".to_owned()),
            _ => None,
        };
        match self {
            Self::Switch => switch(),
            Self::AutoCrlf if lower == "input" => Some(lower),
            Self::AutoCrlf => switch(),
            Self::Eol => matches!(lower.as_str(), "lf" | "crlf" | "native").then_some(lower),
            Self::UsersPath => matches!(scope, b"system" | b"global").then(|| value.to_owned()),
        }
    }
}

/// A private git directory for one read of a worktree. It is gone when this
/// is dropped.
#[derive(Debug)]
pub(super) struct Sealed {
    private: PrivateDir,
    /// The worktree as git names it.
    toplevel: PathBuf,
    /// The worktree's canonical root.
    root: PathBuf,
    head: Option<String>,
    sha256: bool,
    submodules: Vec<Submodule>,
    replaced: Vec<String>,
    nameless: Vec<String>,
    too_large: BTreeSet<String>,
    /// Each with a `/` behind it, sorted, and none of them in another one.
    unheld: Vec<String>,
    /// Whether the executable bit of a file is one of git's modes here.
    trusts_mode: bool,
    /// The most that git may allocate in one piece.
    piece: u64,
    /// The environment of every run, but for the repository's objects and `piece`.
    env: Vec<(&'static str, OsString)>,
    /// The repository's objects, as `GIT_ALTERNATE_OBJECT_DIRECTORIES` takes them.
    objects: OsString,
    /// Pathspecs for what no `diff` is to look at.
    kept_away: Vec<Vec<u8>>,
    until: Instant,
}

/// The names of an index that git must not follow.
struct Astray {
    known: Known,
    /// Each with a NUL after it.
    names: Vec<u8>,
    /// Those of them that this system does not have; lossy UTF-8.
    nameless: Vec<String>,
    /// The entries that stand for a whole folder.
    folders: Vec<Folder>,
    /// For all that git makes of the index, its shared part and its folders.
    written: Room,
    /// For all that is kept here.
    held: Room,
}

/// An entry of a sparse index that stands for a whole folder.
struct Folder {
    /// Its path, with a `/` behind it.
    path: Vec<u8>,
    /// The name of its tree.
    tree: String,
    /// Where in the file the entry has its flags.
    flags_at: u64,
}

impl Astray {
    fn of(root: PathBuf, until: Instant) -> Self {
        Self {
            known: Known::of(root, until),
            names: Vec::new(),
            nameless: Vec::new(),
            folders: Vec::new(),
            written: Room::new(MAX_WRITTEN),
            held: Room::new(MAX_HELD),
        }
    }

    /// Looks at an entry of an index.
    fn read(&mut self, path: &[u8], entry: Entry, oid: &[u8]) -> io::Result<()> {
        if !entry.is_folder() {
            // One without a path has it in the shared part.
            return if path.is_empty() {
                Ok(())
            } else {
                self.look_at(path)
            };
        }
        self.keep(path.len() + 2 * oid.len())?;
        self.folders.push(Folder {
            path: path.to_owned(),
            tree: hexadecimal(oid),
            flags_at: entry.flags_at,
        });
        Ok(())
    }

    /// Fails when the time of the read is over (`TimedOut`), or when there are
    /// too many names that lead away.
    fn look_at(&mut self, name: &[u8]) -> io::Result<()> {
        let is_nameless = match self.known.way(name)? {
            Way::Open => return Ok(()),
            Way::NoName(_) => true,
            Way::BehindLink(_) | Way::ShortName { .. } => false,
        };
        self.keep(name.len() * (1 + usize::from(is_nameless)))?;
        self.names.extend_from_slice(name);
        self.names.push(0);
        if is_nameless {
            self.nameless
                .push(String::from_utf8_lossy(name).into_owned());
        }
        Ok(())
    }

    fn keep(&mut self, len: usize) -> io::Result<()> {
        if self.held.has_name(len) {
            return Ok(());
        }
        Err(index_file::too_many(
            "too many of its names lead away from the worktree",
        ))
    }
}

/// A submodule of the index that is a folder now, or may be one.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Submodule {
    /// Its path in the worktree; lossy UTF-8.
    pub(super) path: String,
    /// Its folder is empty, as `git worktree add` leaves it. Otherwise it may be
    /// at another commit than the index says.
    pub(super) is_empty: bool,
}

impl Sealed {
    /// A private git directory for one read of `worktree`; everything after it
    /// ends by `until`. Beside what the index needs, git may allocate no more than
    /// `max_piece` in one piece.
    ///
    /// # Errors
    ///
    /// * [`AppError::ThreadRead`] with [`NOT_A_WORKTREE`]: `worktree` is not the
    ///   root of a worktree; with [`TOO_MANY`]: its index stands for more files
    ///   than git may be given.
    /// * [`AppError::GitTimeout`]: `until` came first.
    /// * [`AppError::Git`]: git could not read the repository, or the private
    ///   directory could not be made.
    pub(super) fn open_within(
        worktree: &Path,
        until: Instant,
        max_piece: u64,
    ) -> Result<Self, AppError> {
        let (mut sealed, astray) = Self::assemble(worktree, until, max_piece)?;
        sealed.leave_out(astray)?;
        sealed.settle(MAX_REFRESH)?;
        Ok(sealed)
    }

    /// Takes the names of `astray` out of the copied index, before git looks for
    /// any file of it.
    fn leave_out(&mut self, mut astray: Astray) -> Result<(), AppError> {
        self.unfold(&mut astray)?;
        self.nameless = astray.nameless;
        if astray.names.is_empty() {
            return Ok(());
        }
        self.take_out(&astray.names)
    }

    /// Looks at every name that the folders of a sparse index stand for. Git puts
    /// all of them in the place of each folder when it loads such an index, and a
    /// few small trees can stand for more than it has memory for. So they are
    /// counted before it loads the copy. Of a folder whose tree is not there git gets
    /// no entry, and [`Self::unheld`] names it.
    fn unfold(&mut self, astray: &mut Astray) -> Result<(), AppError> {
        let mut folders = std::mem::take(&mut astray.folders);
        if folders.is_empty() {
            return Ok(());
        }
        // What is there is listed whatever type it has: another object of its name
        // can give that one, and git goes on to the tree when it comes to need it.
        let trees = folders.iter().flat_map(|folder| [&*folder.tree, "\n"]);
        let oids: String = trees.collect();
        let ask = ["cat-file", "--batch-check=%(objecttype)"];
        let most = folders.len().saturating_mul(MAX_OBJECT_NAME);
        let kinds = self.run(&ask, Some(oids.as_bytes()), most)?;
        if kinds.cut || !kinds.output.success() {
            return Err(unfinished("cat-file", &kinds));
        }
        let mut kinds = kinds.output.stdout.split(|&byte| byte == b'\n');
        let missing = folders.extract_if(.., |_| {
            let kind = kinds.next().unwrap_or_default();
            kind.ends_with(b" missing")
        });
        let missing: Vec<Folder> = missing.collect();
        if !missing.is_empty() {
            self.cut_entries(&missing.iter().map(|folder| folder.flags_at).collect())?;
            self.keep_unheld(&missing)?;
        }
        if folders.is_empty() {
            return Ok(());
        }
        // One tree of all the folders, each with its number for a name, in the
        // order in which git will read them.
        let list = folders.iter().enumerate();
        let list: Vec<String> = list
            .map(|(at, folder)| format!("040000 tree {}\t{at:010}\0", folder.tree))
            .collect();
        let make = ["mktree", "-z", "--missing"];
        let made = self.run(&make, Some(list.concat().as_bytes()), MAX_OBJECT_NAME)?;
        if made.cut || !made.output.success() {
            return Err(unfinished("mktree", &made));
        }
        let mut path = Vec::new();
        let listed = self.names_below(&made.output.stdout_trimmed(), &mut |name| {
            let mut parts = name.splitn(2, |&byte| byte == b'/');
            let folder = parts
                .next()
                .and_then(|at| str::from_utf8(at).ok()?.parse().ok());
            let folder = folder.and_then(|at: usize| folders.get(at));
            let (Some(folder), Some(rest)) = (folder, parts.next()) else {
                return Err(AppError::Git("unexpected `git ls-tree` record".to_owned()));
            };
            let folder = &folder.path;
            if !astray.written.has_entry(folder.len() + rest.len()) {
                return Err(too_many());
            }
            path.clear();
            path.extend_from_slice(folder);
            path.extend_from_slice(rest);
            if let Some(why) = wrong_name(&path, folder.len(), false) {
                return Err(incomparable(&why));
            }
            astray.look_at(&path).map_err(|why| not_read(&why))
        })?;
        if listed.output.success() {
            Ok(())
        } else {
            Err(refused("ls-tree", &listed.output))
        }
    }

    /// Keeps the names of the folders `missing`, whose trees are not there.
    fn keep_unheld(&mut self, missing: &[Folder]) -> Result<(), AppError> {
        // Git writes the names below one right behind its own.
        if missing.iter().any(|folder| !folder.path.ends_with(b"/")) {
            return Err(incomparable(
                &"the name of a folder whose tree is missing does not end in `/`",
            ));
        }
        let names = missing.iter().map(|folder| &*folder.path);
        self.unheld = names
            .map(|path| String::from_utf8_lossy(path).into_owned())
            .collect();
        self.unheld.sort_unstable();
        self.unheld
            .dedup_by(|next, kept| next.starts_with(kept.as_str()));
        Ok(())
    }

    /// Takes the entries whose flags are at one of `cut` out of the copied index,
    /// without git, which would load it and look for the trees of its folders: see
    /// the module's doc.
    fn cut_entries(&mut self, cut: &HashSet<u64>) -> Result<(), AppError> {
        let index = self.private.0.join("index");
        let without = self.private.0.join("index.cut");
        let from = File::open(&index)?;
        let meta = from.metadata()?;
        let to = File::create_new(&without)?;
        let read = BufReader::new(&from);
        let oid_len = oid_len(self.sha256);
        let write = BufWriter::new(&to);
        index_file::copy_without(cut, read, meta.len(), oid_len, self.until, write)
            .map_err(|why| not_read(&why))?;
        // As in [`copy_aged`].
        to.set_modified(meta.modified()?)?;
        // In version 4 it may have been shorter.
        let more = to.metadata()?.len().saturating_sub(meta.len());
        self.piece += INDEX_IN_MEMORY * more;
        drop((from, to));
        fs::rename(without, index)?;
        Ok(())
    }

    /// Gives `each` the path of every file below `tree`, without looking at any.
    /// Git writes them as it comes to them, and holds only the trees above one. A
    /// failure of git is in the answer, and one of `each` is the error.
    pub(super) fn names_below(
        &self,
        tree: &str,
        each: &mut dyn FnMut(&[u8]) -> Result<(), AppError>,
    ) -> Result<Bounded, AppError> {
        self.stream(&["ls-tree", "-r", "-z", "--name-only", tree], each)
    }

    /// Runs git as [`Self::run`] does, and gives `each` every part of its output
    /// that a NUL ends, as it comes. None of it is kept. An output that did not
    /// come to its end is an error.
    pub(super) fn stream(
        &self,
        args: &[&str],
        each: &mut dyn FnMut(&[u8]) -> Result<(), AppError>,
    ) -> Result<Bounded, AppError> {
        let mut part = Vec::new();
        let mut failed = None;
        let mut take = |piece: &[u8]| {
            for bytes in piece.split_inclusive(|&byte| byte == 0) {
                part.extend_from_slice(bytes);
                let taken = if part.pop_if(|last| *last == 0).is_some() {
                    let taken = each(&part);
                    part.clear();
                    taken
                } else if part.len() > MAX_PATH {
                    Err(incomparable(&"a name in the repository is too long"))
                } else {
                    Ok(())
                };
                if let Err(error) = taken {
                    failed = Some(error);
                    return false;
                }
            }
            true
        };
        let ran = self.start(args, None, usize::MAX, SCAN_TIMEOUT, Some(&mut take))?;
        if let Some(error) = failed {
            return Err(error);
        }
        match (ran.cut, self.time_left().is_zero()) {
            (false, _) => Ok(ran),
            (true, true) => Err(late(cli::subcommand(args))),
            (true, false) => Err(unfinished(&cli::subcommand(args), &ran)),
        }
    }

    /// Refreshes the copied index, and makes it one with which git looks for no
    /// repository in the worktree: see the module's doc. It is an error when the
    /// refresh says more than `max_refresh` bytes.
    fn settle(&mut self, max_refresh: usize) -> Result<(), AppError> {
        let mut refreshed = self.refresh(max_refresh)?;
        if is_over_limit(&refreshed) && self.leave_out_large()? {
            refreshed = self.refresh(max_refresh)?;
        }
        if refreshed.cut {
            return Err(too_many());
        }
        if !matches!(refreshed.output.status.code(), Some(0 | 1)) {
            return Err(refused("update-index", &refreshed.output));
        }
        let listed = self.set_marks()?;
        let differing = refreshed.output.stdout.split(|&byte| byte == b'\n');
        let differing: Vec<&[u8]> = differing
            .filter_map(|line| {
                REFRESH_SAYS
                    .iter()
                    .find_map(|says| line.strip_suffix(*says))
            })
            .chain(listed.with_line_feed.iter().map(Vec::as_slice))
            .collect();
        let submodules = listed.submodules.iter();
        let submodules = submodules
            .filter(|(_, side)| !side.is_skipped)
            .map(|(path, _)| path.as_slice());
        let left_out = self.mark_left_out(differing.iter().copied().chain(submodules))?;

        let mut known = Known::of(self.root.clone(), self.until);
        let mut gone = Vec::new();
        // An unmerged one has an entry for each side.
        let of_one = |(one, _): &(Vec<u8>, _), (next, _): &(Vec<u8>, _)| one == next;
        for sides in listed.submodules.chunk_by(of_one) {
            let [(path, _), ..] = sides else {
                continue;
            };
            self.in_time()?;
            let is_empty = match known.find_bytes(path) {
                Ok(Found::Directory { is_empty }) => is_empty,
                // Nobody knows what is there.
                Err(Blocked::Name | Blocked::Io(_)) => false,
                Err(Blocked::Late) => return Err(late("update-index".to_owned())),
                // A sparse checkout leaves it out.
                Ok(Found::Gone)
                    if left_out.contains(path.as_slice())
                        || sides.iter().all(|(_, side)| side.is_skipped) =>
                {
                    continue;
                }
                found @ (Ok(Found::File { .. } | Found::Link { .. } | Found::Gone)
                | Err(Blocked::BehindLink { .. } | Blocked::NotAFile)) => {
                    if matches!(found, Ok(Found::File { .. } | Found::Link { .. })) {
                        self.replaced
                            .push(String::from_utf8_lossy(path).into_owned());
                    }
                    gone.push(path.as_slice());
                    continue;
                }
            };
            let path = String::from_utf8_lossy(path).into_owned();
            self.submodules.push(Submodule { path, is_empty });
        }
        let mut folders = Folders::of(&self.toplevel, self.root.clone(), self.until);
        for path in differing {
            self.in_time()?;
            if folders
                .has_one_or_a_link_above(path)
                .map_err(|why| not_read(&why))?
            {
                gone.push(path);
            }
        }
        if gone.is_empty() {
            return Ok(());
        }
        let paths: Vec<u8> = gone
            .iter()
            .flat_map(|path| path.iter().copied().chain([0]))
            .collect();
        self.take_out(&paths)
    }

    /// Marks those of `paths` "skip worktree" that are not on the disk because the
    /// patterns of a sparse checkout leave them out, and returns them: see
    /// [`sparse`]. Git compares what the index has for them then. An unmerged one has
    /// no entry that could stand for the file, and is not among them.
    fn mark_left_out<'a>(
        &self,
        paths: impl Iterator<Item = &'a [u8]>,
    ) -> Result<HashSet<&'a [u8]>, AppError> {
        let absent = paths.filter(|path| sparse::is_absent(&inside::below(&self.root, path)));
        let mut left_out = sparse::left_out(&self.toplevel, absent, self.time_left())?;
        if !left_out.is_empty() {
            let (index, bytes) = self.copied_index()?;
            let oid_len = oid_len(self.sha256);
            left_out = index_file::merged(index, bytes, oid_len, self.until, &left_out)
                .map_err(|why| not_read(&why))?;
        }
        if left_out.is_empty() {
            return Ok(left_out);
        }
        let marked: Vec<u8> = left_out
            .iter()
            .flat_map(|path| path.iter().copied().chain([0]))
            .collect();
        let mark = ["update-index", "--no-split-index", "--skip-worktree"];
        let mark = [&mark[..], &["-z", "--stdin"]].concat();
        let ran = self.run(&mark, Some(&marked), MAX_SILENCE)?;
        if ran.cut || !ran.output.success() {
            return Err(unfinished("update-index", &ran));
        }
        Ok(left_out)
    }

    /// Looks at every file of the copied index, also at one that is marked "assume
    /// unchanged", and writes one index that has every entry. Exit status 1 is an
    /// entry that differs or is unmerged. Anything else would leave changes hidden.
    fn refresh(&self, max_refresh: usize) -> Result<Bounded, AppError> {
        let refresh = [
            "update-index",
            "--ignore-submodules",
            "--no-split-index",
            "--force-write-index",
            "--really-refresh",
        ];
        self.run(&refresh, None, max_refresh)
    }

    /// Takes the files out of the copied index that git cannot hold in one piece,
    /// and keeps their paths. `false` when there is none.
    fn leave_out_large(&mut self) -> Result<bool, AppError> {
        let mut paths = Vec::new();
        let mut too_large = BTreeSet::new();
        let mut held = Room::new(MAX_HELD);
        let list = [&UNSEEN[..], &["ls-files", "-z"]].concat();
        let listed = self.stream(&list, &mut |path| {
            self.in_time()?;
            // No link leads to it: such names are out of the index by now.
            let is_large = fs::symlink_metadata(inside::below(&self.root, path))
                .is_ok_and(|meta| meta.is_file() && meta.len() >= self.piece);
            if !is_large {
                return Ok(());
            }
            if !held.has_name(2 * path.len()) {
                return Err(too_many());
            }
            paths.extend_from_slice(path);
            paths.push(0);
            too_large.insert(String::from_utf8_lossy(path).into_owned());
            Ok(())
        })?;
        if !listed.output.success() {
            return Err(refused("ls-files", &listed.output));
        }
        if too_large.is_empty() {
            return Ok(false);
        }
        self.take_out(&paths)?;
        self.too_large = too_large;
        Ok(true)
    }

    /// An error once the time of the read is over.
    fn in_time(&self) -> Result<(), AppError> {
        if self.time_left().is_zero() {
            return Err(late("update-index".to_owned()));
        }
        Ok(())
    }

    /// Marks every submodule of the copied index "assume unchanged", and no other
    /// entry, in the file itself: `git update-index` does not mark one that is
    /// unmerged, and its refresh leaves the mark on a file that is gone.
    fn set_marks(&self) -> Result<index_file::Listed, AppError> {
        let mut index = File::options()
            .read(true)
            .write(true)
            .open(self.private.0.join("index"))?;
        let meta = index.metadata()?;
        let oid_len = oid_len(self.sha256);
        let held = &mut Room::new(MAX_HELD);
        let file = BufReader::new(&index);
        let listed = index_file::submodules(file, meta.len(), oid_len, self.until, held)
            .map_err(|why| not_read(&why))?;
        let submodules = listed.submodules.iter().map(|(_, entry)| entry);
        for entry in submodules.filter(|entry| entry.flags & ASSUME_VALID == 0) {
            index.seek(SeekFrom::Start(entry.flags_at))?;
            index.write_all(&(entry.flags | ASSUME_VALID).to_be_bytes())?;
        }
        for entry in &listed.assumed {
            index.seek(SeekFrom::Start(entry.flags_at))?;
            index.write_all(&(entry.flags & !ASSUME_VALID).to_be_bytes())?;
        }
        // As in [`copy_aged`]: a later time would hide a change.
        index.set_modified(meta.modified()?)?;
        Ok(listed)
    }

    /// Takes `paths`, each with a NUL behind it, out of the copied index. Then
    /// git says that these files are gone. It says nothing of a path that it did
    /// not find, so that all of them are gone from the index is looked at here.
    pub(super) fn take_out(&self, paths: &[u8]) -> Result<(), AppError> {
        // As one file, in which every entry is found.
        let take_out = ["update-index", "--no-split-index", "-z"];
        let take_out = [&UNSEEN[..], &take_out, &["--force-remove", "--stdin"]].concat();
        let ran = self.run(&take_out, Some(paths), MAX_SILENCE)?;
        if ran.cut || !ran.output.success() || is_ignored(&ran.output) {
            return Err(unfinished("update-index", &ran));
        }
        let (index, bytes) = self.copied_index()?;
        let names: HashSet<&[u8]> = paths.split(|&byte| byte == 0).collect();
        match index_file::has_one_of(index, bytes, oid_len(self.sha256), self.until, &names) {
            Ok(false) => Ok(()),
            Ok(true) => Err(incomparable(&"git did not take a name out of it")),
            Err(why) => Err(not_read(&why)),
        }
    }

    /// The copied index to be read, and its length.
    fn copied_index(&self) -> io::Result<(BufReader<File>, u64)> {
        let index = File::open(self.private.0.join("index"))?;
        let bytes = index.metadata()?.len();
        Ok((BufReader::new(index), bytes))
    }

    /// The submodules that git is kept from comparing with their folders, in the
    /// order of the index.
    pub(super) fn submodules(&self) -> &[Submodule] {
        &self.submodules
    }

    /// The paths of the submodules in whose place a file or a link is now, in the
    /// order of the index and lossy UTF-8. Git lists them with the files that it
    /// does not know, unless an ignore file names them.
    pub(super) fn replaced(&self) -> &[String] {
        &self.replaced
    }

    /// The names of the index that this system does not have, lossy UTF-8. Git
    /// would make up another one and look for that, so it was not given them.
    pub(super) fn nameless(&self) -> &[String] {
        &self.nameless
    }

    /// The files, by path and lossy UTF-8, that git was not given because it would
    /// have needed one of them whole and may not have so much. Git takes them for
    /// deleted, or for new.
    pub(super) const fn too_large(&self) -> &BTreeSet<String> {
        &self.too_large
    }

    /// The folders of a sparse index whose trees are missing, lossy UTF-8, each
    /// with a `/` behind it. None is in another one of them. What the index has
    /// there is not known, and git takes it for nothing.
    pub(super) fn unheld(&self) -> &[String] {
        &self.unheld
    }

    /// Whether `path`, lossy UTF-8, is below one of [`Self::unheld`].
    pub(super) fn is_unheld(&self, path: &str) -> bool {
        // What sorts between a folder and a path below it is below that folder too.
        let behind = self.unheld.partition_point(|folder| folder.as_str() < path);
        let before = behind.checked_sub(1).and_then(|at| self.unheld.get(at));
        before.is_some_and(|folder| path.starts_with(folder.as_str()))
    }

    /// Whether the executable bit of a file is one of git's modes here.
    pub(super) const fn trusts_mode(&self) -> bool {
        self.trusts_mode
    }

    /// Everything of [`Self::open_within`] but what git does to the copied index,
    /// and the names in that index which git must not follow.
    fn assemble(
        worktree: &Path,
        until: Instant,
        max_piece: u64,
    ) -> Result<(Self, Astray), AppError> {
        let location = locate(worktree)?;
        let root = location.toplevel.canonicalize()?;
        let mut astray = Astray::of(root.clone(), until);
        let head = head(&location.toplevel, until)?;
        let sha256 = is_sha256(&location.toplevel, until)?;
        let settings = settings(&location.toplevel, until)?;

        let temp = std::path::absolute(std::env::temp_dir())?;
        sweep(&temp, SystemTime::now());
        let private = PrivateDir::create(&temp)?;
        let dir = private.path();
        for below in ["refs", "objects", "info"] {
            fs::create_dir(dir.join(below))?;
        }
        fs::write(dir.join("empty"), "")?;
        let pointed_at = head.as_deref().unwrap_or("ref: refs/heads/none");
        fs::write(dir.join("HEAD"), format!("{pointed_at}\n"))?;
        fs::write(dir.join("config"), configuration(dir, sha256, &settings)?)?;
        for name in ["exclude", "attributes"] {
            copy_info(&location.common_dir, dir, name)?;
        }
        let index_bytes = copy_index(&location.git_dir, dir, sha256, until, &mut astray)?;
        let piece = max_piece + INDEX_IN_MEMORY * index_bytes;

        let mut env = vec![
            ("GIT_DIR", dir.into()),
            ("GIT_COMMON_DIR", dir.into()),
            ("GIT_WORK_TREE", location.toplevel.clone().into()),
            ("GIT_CONFIG_NOSYSTEM", "1".into()),
            ("GIT_CONFIG_GLOBAL", dir.join("empty").into()),
            ("GIT_ATTR_NOSYSTEM", "1".into()),
            ("GIT_LITERAL_PATHSPECS", "1".into()),
            ("GIT_NO_REPLACE_OBJECTS", "1".into()),
            ("GIT_PAGER", "cat".into()),
        ];
        env.extend(no_fetch());
        let sealed = Self {
            objects: quoted(&location.common_dir.join("objects").to_string_lossy()).into(),
            private,
            toplevel: location.toplevel,
            root,
            head,
            sha256,
            submodules: Vec::new(),
            replaced: Vec::new(),
            nameless: Vec::new(),
            too_large: BTreeSet::new(),
            unheld: Vec::new(),
            trusts_mode: !settings.contains(&("fileMode", "false".to_owned())),
            piece,
            env,
            kept_away: Vec::new(),
            until,
        };
        Ok((sealed, astray))
    }

    /// Runs git in the private directory, and stops it at `max_stdout` or when
    /// the time is over.
    ///
    /// # Errors
    ///
    /// * [`AppError::GitTimeout`]: there was no time left, or not enough.
    /// * [`AppError::Git`]: git could not be started.
    pub(super) fn run(
        &self,
        args: &[&str],
        stdin: Option<&[u8]>,
        max_stdout: usize,
    ) -> Result<Bounded, AppError> {
        if args.first() == Some(&"hash-object") && args.contains(&"-w") {
            // What is there already is not written, and would get a new time.
            let name_only: Vec<&str> = args.iter().copied().filter(|&arg| arg != "-w").collect();
            let named = self.start(&name_only, stdin, max_stdout, SCAN_TIMEOUT, None)?;
            let is_there = ["cat-file", "-e", &named.output.stdout_trimmed()];
            if named.cut
                || !named.output.success()
                || self
                    .start(&is_there, None, MAX_OBJECT_NAME, SCAN_TIMEOUT, None)?
                    .output
                    .success()
            {
                return Ok(named);
            }
        }
        self.start(args, stdin, max_stdout, SCAN_TIMEOUT, None)
    }

    /// [`Self::run`] without standard input, stopped after `limit` if that
    /// comes before the end of the read.
    pub(super) fn run_within(
        &self,
        limit: Duration,
        args: &[&str],
        max_stdout: usize,
    ) -> Result<Bounded, AppError> {
        self.start(args, None, max_stdout, limit, None)
    }

    fn start(
        &self,
        args: &[&str],
        stdin: Option<&[u8]>,
        max_stdout: usize,
        limit: Duration,
        each: Option<Each<'_>>,
    ) -> Result<Bounded, AppError> {
        let command = cli::subcommand(args);
        let mut args = args.to_vec();
        let mut env = self.env.clone();
        env.push(("GIT_ALLOC_LIMIT", self.piece.to_string().into()));
        let is_kept_away = command == "diff" && !self.kept_away.is_empty();
        // Behind the subcommand, which a setting can stand before.
        let options = 1 + args.iter().position(|&arg| arg == command).unwrap_or(0);
        if command == "diff" {
            args.insert(options, "--ignore-submodules=dirty");
            self.take_the_time_away()?;
        }
        if is_kept_away {
            env.push(("GIT_LITERAL_PATHSPECS", "0".into()));
            if cfg!(windows) {
                args.insert(options, "--stdin");
            }
        }
        if command == "check-ignore" {
            // It knows no literal pathspecs, and takes no pattern for one anyway.
            env.push(("GIT_LITERAL_PATHSPECS", "0".into()));
        }
        // These write objects, and see none of the repository's.
        if !matches!(command.as_str(), "write-tree" | "mktree") {
            env.push(("GIT_ALTERNATE_OBJECT_DIRECTORIES", self.objects.clone()));
        }
        let args = args_in(&self.toplevel, &args);
        #[cfg_attr(windows, expect(unused_mut, reason = "the unix arm adds to it"))]
        let mut args: Vec<OsString> = args.into_iter().map(OsString::from).collect();
        #[cfg_attr(unix, expect(unused_mut, reason = "the windows arm sets it"))]
        let mut stdin = stdin;
        #[cfg(unix)]
        if is_kept_away {
            use std::os::unix::ffi::OsStringExt;
            args.extend(self.kept_away.iter().cloned().map(OsString::from_vec));
        }
        #[cfg(windows)]
        let lines =
            is_kept_away.then(|| [b"--".as_slice(), &self.kept_away.join(&b'\n')].join(&b'\n'));
        #[cfg(windows)]
        if let Some(lines) = &lines {
            stdin = Some(lines);
        }
        bounded(
            &args,
            &Bounds {
                env: Env::Own(&env),
                stdin,
                max_stdout,
                timeout: limit.min(self.time_left()),
            },
            each,
        )
    }

    /// Makes the copied index one of no time, so that a `diff` opens no file while
    /// it walks through the base: see the module's doc. Git would compare each one
    /// that is as new as the index, or newer, and [`Self::refresh`] did.
    ///
    /// [`keep_no_time`] says which time that is.
    fn take_the_time_away(&self) -> Result<(), AppError> {
        let index = self.private.0.join("index");
        let index = File::options().write(true).open(index);
        let Some(index) = absent_is_fine(index)? else {
            return Ok(());
        };
        keep_no_time(|time| {
            index.set_modified(time)?;
            index.metadata()?.modified()
        })
    }

    /// From here on no `diff`, whose arguments must end with `--`, looks at any of
    /// `paths` or what is below them, neither for a file nor for an attribute. A
    /// path that ends in `/` is only what is below it.
    ///
    /// # Errors
    ///
    /// [`AppError::Git`]: git cannot be told one of them on this system.
    pub(super) fn keep_away(
        &mut self,
        paths: impl IntoIterator<Item = Vec<u8>>,
    ) -> Result<(), AppError> {
        self.kept_away.clear();
        for path in paths {
            // On Windows an argument is text, and these need not be. So git gets
            // them as lines there, and strips a CR before the line feed too.
            if cfg!(windows) && path.iter().any(|byte| matches!(byte, b'\n' | b'\r')) {
                let path = String::from_utf8_lossy(&path);
                return Err(AppError::Git(format!(
                    "{path:?} of the first commit cannot be left out here"
                )));
            }
            let but = b":(top,exclude,literal)".as_slice();
            self.kept_away.push([but, &path].concat());
        }
        Ok(())
    }

    /// What is left until the end of the read; zero once it is over.
    pub(super) fn time_left(&self) -> Duration {
        self.until.saturating_duration_since(Instant::now())
    }

    /// Forgets the copied index: the next `update-index --add` makes one of its
    /// own entries only.
    pub(super) fn forget_index(&self) -> Result<(), AppError> {
        absent_is_fine(fs::remove_file(self.private.0.join("index")))?;
        Ok(())
    }

    /// From here on no line end is converted: adds the line `* -text` to the
    /// private `info/attributes`, which goes before every other attributes file.
    pub(super) fn keep_line_ends(&self) -> Result<(), AppError> {
        // The copy may end without a line feed.
        File::options()
            .append(true)
            .create(true)
            .open(self.private.0.join("info/attributes"))?
            .write_all(b"\n* -text\n")?;
        Ok(())
    }

    /// The worktree's canonical root, for [`Known`]. On Windows it is verbatim,
    /// and no path for git.
    pub(super) fn root(&self) -> &Path {
        &self.root
    }

    /// `HEAD`'s commit; `None` on a branch without one.
    pub(super) fn head(&self) -> Option<&str> {
        self.head.as_deref()
    }

    #[cfg(test)]
    fn dir(&self) -> &Path {
        self.private.path()
    }
}

/// The private directory itself, removed on drop.
#[derive(Debug)]
pub(super) struct PrivateDir(PathBuf);

impl PrivateDir {
    /// Creates one below `temp`, for this user alone. One that is there already
    /// is an error.
    pub(super) fn create(temp: &Path) -> io::Result<Self> {
        let dir = temp.join(format!("{PREFIX}{}", Uuid::new_v4()));
        #[cfg_attr(windows, expect(unused_mut, reason = "the unix arm sets the mode"))]
        let mut builder = DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir)?;
        Ok(Self(dir))
    }

    /// Where it is.
    pub(super) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            tracing::warn!(dir = %self.0.display(), %error, "a private git directory was not removed");
        }
    }
}

/// Removes the private directories in `temp` that were left behind when this
/// app was killed or crashed. A link of such a name is left alone.
fn sweep(temp: &Path, now: SystemTime) {
    let is_left_behind = |entry: &fs::DirEntry| -> io::Result<bool> {
        Ok(entry.file_name().to_string_lossy().starts_with(PREFIX)
            && entry.file_type()?.is_dir()
            && now
                .duration_since(entry.metadata()?.modified()?)
                .is_ok_and(|age| age > LEFT_BEHIND))
    };
    let entries = match fs::read_dir(temp) {
        Ok(entries) => entries,
        Err(error) => {
            tracing::debug!(%error, "the temp directory was not swept");
            return;
        }
    };
    for entry in entries.flatten() {
        let swept = is_left_behind(&entry).and_then(|old| {
            if old {
                fs::remove_dir_all(entry.path())
            } else {
                Ok(())
            }
        });
        if let Err(error) = swept {
            tracing::debug!(dir = %entry.path().display(), %error, "an old private git directory stays");
        }
    }
}

/// [`cli::run_bounded`], whose timeout is reported as that of the whole read,
/// not as the rest of the time that happened to be left.
fn bounded(
    args: &[impl AsRef<OsStr>],
    bounds: &Bounds<'_>,
    each: Option<Each<'_>>,
) -> Result<Bounded, AppError> {
    let ran = match each {
        _ if bounds.timeout.is_zero() => Err(late(cli::subcommand(args))),
        Some(each) => cli::run_streamed(args, bounds, each),
        None => cli::run_bounded(args, bounds),
    };
    ran.map_err(|error| match error {
        AppError::GitTimeout { command, .. } => late(command),
        other => other,
    })
}

/// Gives an index the time 0, which git takes for none: no file is new by it.
/// `keep` sets a time and says which one the file has then.
///
/// By the latest time that an index can name, in the year 2106, the files of that
/// second would be new. It is for a temp directory that has no year 1970: FAT
/// begins in 1980, ends in 2107 and has only even seconds.
fn keep_no_time(
    mut keep: impl FnMut(SystemTime) -> io::Result<SystemTime>,
) -> Result<(), AppError> {
    let mut is_kept = |seconds: u32| {
        let time = SystemTime::UNIX_EPOCH + Duration::from_secs(seconds.into());
        keep(time).is_ok_and(|kept| kept == time)
    };
    if [0, u32::MAX - 1].into_iter().any(&mut is_kept) {
        Ok(())
    } else {
        Err(AppError::Git(
            "the system's temp directory does not keep the time of a file".to_owned(),
        ))
    }
}

pub(super) fn late(command: String) -> AppError {
    AppError::GitTimeout {
        command,
        timeout: SCAN_TIMEOUT,
    }
}

pub(super) fn refused(command: &str, output: &GitOutput) -> AppError {
    AppError::Git(format!("`git {command}` failed: {}", output.stderr.trim()))
}

/// The error of a git that failed, or whose output was not read to its end.
pub(super) fn unfinished(command: &str, ran: &Bounded) -> AppError {
    if ran.cut {
        return AppError::Git(format!("`git {command}` wrote more than is read of it"));
    }
    refused(command, &ran.output)
}

/// The error of a read that would make git hold too many names.
pub(super) fn too_many() -> AppError {
    AppError::ThreadRead(TOO_MANY.to_owned())
}

/// Why the copied index was not read to its end, or its names not looked at.
fn not_read(why: &io::Error) -> AppError {
    match why.kind() {
        // The run that the copy is for.
        io::ErrorKind::TimedOut => late("update-index".to_owned()),
        io::ErrorKind::FileTooLarge => too_many(),
        _ => incomparable(why),
    }
}

/// Why no worktree can be compared by the copied index.
fn incomparable(why: &dyn Display) -> AppError {
    AppError::Git(format!("the index cannot be compared: {why}"))
}

/// Whether git can list the files that it does not know and look into no other
/// repository for it: see [`LISTS_IN_PLACE`]. One whose version is not known
/// may not.
pub(super) fn may_list_others() -> bool {
    !cfg!(windows) || lists_in_place(&cli::probe_capability())
}

fn lists_in_place(git: &GitCapability) -> bool {
    matches!(git, GitCapability::Available { version } if *version >= LISTS_IN_PLACE)
}

/// Whether git failed because it may not have as much in one piece as it needed:
/// `fatal: attempting to allocate <bytes> over limit <bytes>`.
fn is_over_limit(ran: &Bounded) -> bool {
    let says =
        |line: &str| line.contains("attempting to allocate ") && line.contains(" over limit ");
    !ran.cut && !ran.output.success() && ran.output.raw_stderr().lines().any(says)
}

/// Whether `git update-index` left out a path that it was given.
pub(super) fn is_ignored(output: &GitOutput) -> bool {
    output.raw_stderr().contains("Ignoring path")
}

/// What stands in the directories of a worktree, looked at as git spells their
/// paths: on Windows `a.` is `a` then, and a junction is a folder.
struct Folders<'a> {
    toplevel: &'a Path,
    known: Known,
    /// Whether a directory has a folder in it, or may have one.
    with_folders: HashMap<PathBuf, bool>,
}

impl<'a> Folders<'a> {
    fn of(toplevel: &'a Path, root: PathBuf, until: Instant) -> Self {
        Self {
            toplevel,
            known: Known::of(root, until),
            with_folders: HashMap::new(),
        }
    }

    /// Whether at `path`, that of an entry of the index that is no submodule,
    /// git would look for a repository, because a folder is there, or would go
    /// through a link. Fails only when the time of the read is over.
    fn has_one_or_a_link_above(&mut self, path: &[u8]) -> io::Result<bool> {
        if !matches!(self.known.way(path)?, Way::Open) {
            return Ok(true);
        }
        #[cfg(unix)]
        let path: &Path = <OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(path).as_ref();
        // What git makes of other bytes there is not known here.
        #[cfg(windows)]
        let Ok(path) = str::from_utf8(path).map(Path::new) else {
            return Ok(true);
        };
        // Thousands of files may be gone, and one look at their directory is
        // enough for them.
        Ok(path.parent().is_none_or(|dir| self.has_folders(dir))
            && fs::symlink_metadata(self.toplevel.join(path))
                .is_ok_and(|meta| is_folder(meta.file_type())))
    }

    fn has_folders(&mut self, dir: &Path) -> bool {
        self.with_folders.get(dir).copied().unwrap_or_else(|| {
            let has_folders = fs::read_dir(self.toplevel.join(dir)).map_or(true, |mut entries| {
                entries.any(|entry| {
                    entry
                        .and_then(|entry| entry.file_type())
                        .map_or(true, is_folder)
                })
            });
            self.with_folders.insert(dir.to_owned(), has_folders);
            has_folders
        })
    }
}

/// Whether git takes a file of this type for a directory. On Windows a junction
/// is one for git, and no other link to a directory can be told from it here.
fn is_folder(kind: FileType) -> bool {
    #[cfg(windows)]
    if std::os::windows::fs::FileTypeExt::is_symlink_dir(&kind) {
        return true;
    }
    kind.is_dir()
}

fn absent_is_fine<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Where `worktree` and its repository are. Git's own check of who owns them
/// runs here.
fn locate(worktree: &Path) -> Result<Location, AppError> {
    match repo::locate(worktree) {
        // Without its `.git` file a worktree resolves to a repository above it.
        Ok(location) if !location.is_toplevel(worktree) => {
            Err(AppError::ThreadRead(NOT_A_WORKTREE.to_owned()))
        }
        Err(AppError::Git(reason)) if reason.contains(repo::NOT_IN_A_REPOSITORY) => {
            Err(AppError::ThreadRead(NOT_A_WORKTREE.to_owned()))
        }
        located => located,
    }
}

/// [`NO_FETCH`], as a run takes it.
pub(super) fn no_fetch() -> [(&'static str, OsString); 2] {
    NO_FETCH.map(|(name, value)| (name, value.into()))
}

/// Asks the repository itself, in `toplevel`. Only for the questions of this
/// module, which were seen to start no program and to write nothing, and not
/// for one that loads the index: see the module's doc.
fn ask(toplevel: &Path, until: Instant, args: &[&str]) -> Result<GitOutput, AppError> {
    let mut quiet = vec!["-c", "core.fsmonitor=false"];
    quiet.extend(args);
    let args = args_in(toplevel, &quiet);
    let time_left = until.saturating_duration_since(Instant::now());
    let asked = bounded(
        &args,
        &Bounds {
            env: Env::Also(&no_fetch()),
            stdin: None,
            max_stdout: MAX_ANSWER,
            timeout: time_left.min(READ_TIMEOUT),
        },
        None,
    )?;
    if asked.cut {
        return Err(AppError::Git(format!(
            "`git {}` said more than {MAX_ANSWER} bytes",
            cli::subcommand(&args)
        )));
    }
    Ok(asked.output)
}

/// `HEAD`'s commit, by its name alone: without `^{commit}`, which would read
/// the object and, in a partial clone, fetch it.
fn head(toplevel: &Path, until: Instant) -> Result<Option<String>, AppError> {
    let output = ask(toplevel, until, &["rev-parse", "--verify", "-q", "HEAD"])?;
    match output.status.code() {
        Some(0) => Ok(Some(output.stdout_trimmed())),
        Some(1) => Ok(None),
        _ => Err(refused("rev-parse", &output)),
    }
}

fn is_sha256(toplevel: &Path, until: Instant) -> Result<bool, AppError> {
    let output = ask(toplevel, until, &["rev-parse", "--show-object-format"])?;
    match output.stdout_trimmed().as_str() {
        "sha1" if output.success() => Ok(false),
        "sha256" if output.success() => Ok(true),
        _ => Err(refused("rev-parse", &output)),
    }
}

/// The settings that are carried over, as they are written.
fn settings(toplevel: &Path, until: Instant) -> Result<Vec<(&'static str, String)>, AppError> {
    let list = ["config", "--show-scope", "-z", "--get-regexp", CARRIED_KEYS];
    let output = ask(toplevel, until, &list)?;
    match output.status.code() {
        Some(0) => Ok(carried(&output.stdout)),
        // None of them is set.
        Some(1) => Ok(Vec::new()),
        _ => Err(refused("config", &output)),
    }
}

/// What of `listed`, the output of `git config --show-scope -z --get-regexp`,
/// is carried over, sorted by key. The last value that is one of its kind wins.
///
/// A record is `<scope> NUL <key> LF <value> NUL`; a key without a value has no
/// line feed, and means `true`.
fn carried(listed: &[u8]) -> Vec<(&'static str, String)> {
    let mut kept = BTreeMap::new();
    let mut fields = listed.split(|&byte| byte == 0);
    while let (Some(scope), Some(setting)) = (fields.next(), fields.next()) {
        let setting = String::from_utf8_lossy(setting);
        let (key, value) = setting.split_once('\n').unwrap_or((&setting, "true"));
        let known = CARRIED.iter().find(|(listed_as, ..)| *listed_as == key);
        if let Some((_, written_as, kind)) = known
            && let Some(value) = kind.accept(scope, value)
        {
            kept.insert(*written_as, value);
        }
    }
    kept.into_iter().collect()
}

/// The private configuration.
fn configuration(
    dir: &Path,
    sha256: bool,
    settings: &[(&'static str, String)],
) -> Result<String, AppError> {
    let no_hooks = dir.join("no-hooks").to_string_lossy().into_owned();
    let mut lines = vec![
        "[core]".to_owned(),
        format!("repositoryformatversion = {}", u8::from(sha256)),
        "bare = false".to_owned(),
        "fsmonitor = false".to_owned(),
        "untrackedCache = false".to_owned(),
        format!("hooksPath = {}", config_value(&no_hooks)?),
        "safecrlf = false".to_owned(),
        "quotePath = false".to_owned(),
        "bigFileThreshold = 5242880".to_owned(),
        // The repository's file of that name says which tree a commit has, and
        // git takes its word for it without looking at the commit.
        "commitGraph = false".to_owned(),
        // Files marked "skip worktree" that are on disk are compared all the same.
        "sparseCheckout = true".to_owned(),
    ];
    for (key, value) in settings {
        lines.push(format!("{key} = {}", config_value(value)?));
    }
    lines.extend([
        "[protocol]".to_owned(),
        "allow = never".to_owned(),
        // With more than two, git takes the entries from where an extension of
        // the index says they are, which `index_file` does not look at.
        "[index]".to_owned(),
        "threads = 1".to_owned(),
    ]);
    if sha256 {
        lines.extend([
            "[extensions]".to_owned(),
            "objectFormat = sha256".to_owned(),
        ]);
    }
    Ok(lines.join("\n") + "\n")
}

/// `value` between double quotes for git's configuration, where a line break
/// would end it.
fn config_value(value: &str) -> Result<String, AppError> {
    if value.contains(['\n', '\r', '\0']) {
        return Err(AppError::Git(format!(
            "a git setting holds a line break: {value:?}"
        )));
    }
    Ok(quoted(value))
}

/// `text` between double quotes, as git reads it in a configuration and in a
/// list of object directories. The quotes keep a `:` in a path from ending it.
fn quoted(text: &str) -> String {
    let escaped = text
        .replace('\\', r"\\")
        .replace('"', "\\\"")
        .replace('\n', r"\n");
    format!("\"{escaped}\"")
}

/// Opens the file `path` of the repository, if there is one. A link is not
/// followed, though git itself would.
fn open_unfollowed(path: &Path) -> Result<Option<(File, u64)>, AppError> {
    absent_is_fine(open_regular(path)).map_err(|error| {
        let is_link = fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink());
        let why = if is_link {
            "it is a link, which is not followed".to_owned()
        } else {
            error.to_string()
        };
        AppError::Git(format!("{} was not opened: {why}", path.display()))
    })
}

/// Copies `info/<name>` of the repository, if it is there.
fn copy_info(common_dir: &Path, dir: &Path, name: &str) -> Result<(), AppError> {
    let from = common_dir.join("info").join(name);
    let Some((mut file, _)) = open_unfollowed(&from)? else {
        return Ok(());
    };
    let bytes = read_at_most(&mut file, MAX_INFO)?
        .ok_or_else(|| AppError::Git(format!("{} is too large to be read", from.display())))?;
    fs::write(dir.join("info").join(name), bytes)?;
    Ok(())
}

/// Copies the index in `git_dir`, if there is one, and the shared part of a split
/// one, without their lists of trees, and shows `astray` every name in them.
/// Returns how large the copies are together.
fn copy_index(
    git_dir: &Path,
    dir: &Path,
    sha256: bool,
    until: Instant,
    astray: &mut Astray,
) -> Result<u64, AppError> {
    let index = git_dir.join("index");
    let copy = dir.join("index");
    let Some(bytes) = copy_aged(&index, &copy, until)? else {
        return Ok(0);
    };
    let Some(shared) = read_copy(&copy, &index, sha256, until, astray)? else {
        return Ok(bytes);
    };
    let name = format!("sharedindex.{shared}");
    let from = git_dir.join(&name);
    let copy = dir.join(name);
    let Some(shared_bytes) = copy_aged(&from, &copy, until)? else {
        return Err(AppError::Git(format!(
            "{} is missing, which the index is a part of",
            from.display()
        )));
    };
    let shared = read_copy(&copy, &from, sha256, until, astray)?;
    if !astray.folders.is_empty() {
        // Git writes none, and an entry of the own part could give a folder of the
        // shared part another tree than the one that would be looked at.
        return Err(incomparable(
            &"it is split, and has an entry for a whole folder",
        ));
    }
    match shared {
        None => Ok(bytes + shared_bytes),
        Some(_) => Err(AppError::Git(format!(
            "{} is no shared part: it is split itself",
            from.display()
        ))),
    }
}

/// The length of an object id in bytes.
fn oid_len(sha256: bool) -> usize {
    if sha256 { 32 } else { 20 }
}

/// Reads `copy`, a copy of the index file `original`, and takes the list of
/// trees out of it. Returns the name of its shared part, if it has one.
fn read_copy(
    copy: &Path,
    original: &Path,
    sha256: bool,
    until: Instant,
    astray: &mut Astray,
) -> Result<Option<String>, AppError> {
    let mut file = File::options().read(true).write(true).open(copy)?;
    let bytes = file.metadata()?.len();
    let mut written = std::mem::replace(&mut astray.written, Room::new(0));
    let index = BufReader::new(&file);
    let oid_len = oid_len(sha256);
    let look_at = |path: &[u8], entry, start: &[u8]| {
        astray.read(path, entry, index_file::oid_in(start, oid_len))
    };
    let read = index_file::read_through(index, bytes, oid_len, until, &mut written, look_at);
    astray.written = written;
    let read = read.map_err(|why| match why.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::FileTooLarge => not_read(&why),
        _ => AppError::Git(format!(
            "{} is not a git index that can be read: {why}",
            original.display()
        )),
    })?;
    if let Some(trees) = read.trees {
        let written_at = file.metadata()?.modified()?;
        cut_out(&mut file, trees)?;
        file.set_modified(written_at)?;
    }
    Ok(read.shared)
}

/// Takes the bytes `cut` out of `file`, and holds no more than a piece of it.
fn cut_out(file: &mut File, cut: Range<u64>) -> io::Result<()> {
    let (mut from, mut to) = (cut.end, cut.start);
    let mut piece = Vec::new();
    loop {
        piece.clear();
        file.seek(SeekFrom::Start(from))?;
        let read = Read::by_ref(file)
            .take(COPY_PIECE)
            .read_to_end(&mut piece)?;
        if read == 0 {
            return file.set_len(to);
        }
        file.seek(SeekFrom::Start(to))?;
        file.write_all(&piece)?;
        from += read as u64;
        to += read as u64;
    }
}

/// Copies the index file `from` to `to` and gives the copy the age of the
/// original. Returns how large it is; `None` when there is none.
///
/// Git calls an entry clean without reading the file when the file is older
/// than the index. A copy with today's time would hide a file that was changed
/// in the second in which the index was written. Two times would hide more, and
/// the copy does not get them: by the time 0 git takes no file for a new one, and
/// by one that has not come yet not even a file that is newer than now.
fn copy_aged(from: &Path, to: &Path, until: Instant) -> Result<Option<u64>, AppError> {
    let Some((mut file, bytes)) = open_unfollowed(from)? else {
        return Ok(None);
    };
    let too_large = || AppError::Git(format!("{} is too large to be copied", from.display()));
    if bytes > MAX_INDEX {
        return Err(too_large());
    }
    let first = SystemTime::UNIX_EPOCH + Duration::from_secs(1);
    let written_at = file.metadata()?.modified()?;
    let written_at = written_at.min(SystemTime::now()).max(first);
    let mut copy = File::create_new(to)?;
    let mut copied = 0;
    loop {
        if Instant::now() >= until {
            // The run that this copy is for.
            return Err(late("update-index".to_owned()));
        }
        let piece = io::copy(&mut Read::by_ref(&mut file).take(COPY_PIECE), &mut copy)?;
        copied += piece;
        if copied > MAX_INDEX {
            return Err(too_large());
        }
        if piece < COPY_PIECE {
            break;
        }
    }
    copy.set_modified(written_at)?;
    Ok(Some(copied))
}

#[cfg(test)]
mod tests {
    use std::assert_matches;

    use super::*;
    use crate::git::cli::CREATE_TIMEOUT;
    use crate::git::test_support::{
        TempRepo, arm, bytes_below, git_in, link_dir, oid_bytes, write_file,
    };
    use crate::test_support::temp_dir;

    impl Sealed {
        /// As a read of a thread opens it.
        fn open(worktree: &Path, until: Instant) -> Result<Self, AppError> {
            Self::open_within(worktree, until, MAX_PIECE)
        }
    }

    fn soon() -> Instant {
        Instant::now() + SCAN_TIMEOUT
    }

    /// The time of the copied index, before anything of git's rewrote it.
    fn private_index_time(worktree: &Path) -> SystemTime {
        let (sealed, _) = Sealed::assemble(worktree, soon(), MAX_PIECE).unwrap();
        let copy = fs::metadata(sealed.dir().join("index")).unwrap();
        copy.modified().unwrap()
    }

    /// What `run` prints, asserting that it succeeded.
    #[track_caller]
    fn says(sealed: &Sealed, args: &[&str]) -> String {
        let ran = sealed.run(args, None, 100_000).unwrap();
        assert!(ran.output.success() && !ran.cut, "{}", ran.output.stderr);
        ran.output.stdout_trimmed()
    }

    /// The traps that ran since the last look.
    fn ran(marker: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_to_string(marker)
            .unwrap_or_default()
            .lines()
            .map(|line| line.trim().to_owned())
            .collect();
        let _ = fs::remove_file(marker);
        names.sort();
        names.dedup();
        names
    }

    /// The times of all files below `dir`.
    fn times_below(dir: &Path) -> Vec<(PathBuf, SystemTime)> {
        bytes_below(dir)
            .into_keys()
            .map(|path| {
                let time = fs::symlink_metadata(&path).unwrap().modified().unwrap();
                (path, time)
            })
            .collect()
    }

    /// Makes the files below `objects` an hour old, and returns their times.
    fn make_old(objects: &Path) -> Vec<(PathBuf, SystemTime)> {
        for path in bytes_below(objects).into_keys() {
            let mut permissions = fs::metadata(&path).unwrap().permissions();
            #[expect(
                clippy::permissions_set_readonly_false,
                reason = "a fixture's object, which Windows opens for a new time only so"
            )]
            permissions.set_readonly(false);
            fs::set_permissions(&path, permissions).unwrap();
            let file = File::options().write(true).open(&path).unwrap();
            file.set_modified(SystemTime::now() - Duration::from_hours(1))
                .unwrap();
        }
        times_below(objects)
    }

    #[test]
    fn test_a_sealed_run_starts_no_program_of_the_repository_and_writes_nothing_there() {
        let repo = TempRepo::new("sealed");
        let wt = repo.add_worktree("wt", "swarm/sealed");
        write_file(&wt, "a.lfs", "one\n");
        git_in(&wt, &["add", "a.lfs"]);
        git_in(&wt, &["commit", "-m", "a"]);
        let marker = arm(&repo, &wt);

        // The control: the same question, asked as git is asked elsewhere, does run them.
        write_file(&wt, "a.lfs", "two\n");
        cli::run(&args_in(&wt, &["diff", "HEAD"]), SCAN_TIMEOUT).unwrap();
        let ran = fs::read_to_string(&marker).expect("the traps are armed");
        assert!(ran.contains("clean") && ran.contains("fsmonitor"), "{ran}");
        fs::remove_file(&marker).unwrap();

        write_file(&wt, "a.lfs", "three\n");
        let before = bytes_below(repo.base());
        let times = times_below(repo.base());
        let sealed = Sealed::open(&wt, soon()).unwrap();
        let diff = sealed
            .run(
                &["diff", "--no-ext-diff", "--no-textconv", "HEAD"],
                None,
                100_000,
            )
            .unwrap();
        assert!(String::from_utf8_lossy(&diff.output.stdout).contains("+three"));
        sealed
            .run(
                &["ls-files", "--others", "--exclude-standard"],
                None,
                100_000,
            )
            .unwrap();
        // Git makes an object read-only, which must not keep it here.
        let stored = sealed
            .run(&["hash-object", "-w", "--stdin"], Some(b"three\n"), 100)
            .unwrap();
        assert!(stored.output.success());
        let private = sealed.dir().to_path_buf();
        assert!(private.is_dir());
        drop(sealed);
        assert!(!private.exists(), "nothing is left behind");
        assert!(
            !marker.exists(),
            "{}",
            fs::read_to_string(&marker).unwrap_or_default()
        );
        assert_eq!(bytes_below(repo.base()), before);
        assert_eq!(times_below(repo.base()), times);
    }

    /// Each program that [`arm`] puts into a configuration does run when git is
    /// asked for what it is for, so that "nothing ran" says something. (The
    /// pager waits for a terminal, see there.)
    #[test]
    fn test_every_trap_of_the_repository_is_armed() {
        let repo = TempRepo::new("armed");
        let wt = repo.add_worktree("wt", "swarm/armed");
        for name in ["a.lfs", "plain.txt"] {
            write_file(&wt, name, "one\n");
        }
        git_in(&wt, &["add", "."]);
        git_in(&wt, &["commit", "-m", "two files"]);
        let marker = arm(&repo, &wt);
        write_file(
            &wt,
            ".gitattributes",
            "* diff=evil\n*.lfs filter=evil\nplain.txt !diff\n",
        );
        for name in ["a.lfs", "plain.txt"] {
            write_file(&wt, name, "two\n");
        }
        let plain = |args: &[&str]| {
            cli::run(&args_in(&wt, args), CREATE_TIMEOUT).unwrap();
            ran(&marker)
        };
        assert_eq!(plain(&["config", "--list"]), [""; 0]);
        let diff = plain(&["diff", "HEAD"]);
        assert_eq!(
            diff,
            ["clean", "command", "external", "fsmonitor", "smudge"]
        );
        let text = plain(&["diff", "--no-ext-diff", "HEAD"]);
        assert!(text.contains(&"textconv".to_owned()), "{text:?}");
        let add = plain(&["add", "a.lfs"]);
        assert!(add.contains(&"hook".to_owned()), "{add:?}");
        fs::remove_file(wt.join("a.lfs")).unwrap();
        let checkout = plain(&["checkout", "--", "a.lfs"]);
        assert!(checkout.contains(&"smudge".to_owned()), "{checkout:?}");
        // Without the user's own helpers and prompts, which are not to be asked.
        write_file(repo.base(), "empty.cfg", "");
        let ask = Bounds {
            env: Env::Own(&[
                ("GIT_CONFIG_NOSYSTEM", "1".into()),
                (
                    "GIT_CONFIG_GLOBAL",
                    repo.base().join("empty.cfg").into_os_string(),
                ),
                ("GIT_ASKPASS", OsString::new()),
            ]),
            stdin: Some(b"protocol=https\nhost=example.invalid\n\n"),
            max_stdout: 1000,
            timeout: READ_TIMEOUT,
        };
        cli::run_bounded(&args_in(&wt, &["credential", "fill"]), &ask).unwrap();
        assert_eq!(ran(&marker), ["credential get"]);
    }

    /// `git diff` starts `git status` in a submodule, which obeys the
    /// submodule's own configuration, and `.gitmodules` can ask for it.
    #[test]
    fn test_a_submodule_starts_nothing_either() {
        let repo = TempRepo::new("submodule");
        let wt = repo.add_worktree("wt", "swarm/submodule");
        let inner = TempRepo::new("submodule-inner");
        git_in(&wt, &["clone", &inner.root().display().to_string(), "sub"]);
        write_file(
            &wt,
            ".gitmodules",
            "[submodule \"sub\"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n",
        );
        git_in(&wt, &["add", "."]);
        git_in(&wt, &["commit", "-m", "a submodule"]);
        let marker = repo.base().join("ran.txt");
        let trap = format!(
            "echo fsmonitor >> '{}'; false",
            marker.display().to_string().replace('\\', "/")
        );
        git_in(&wt.join("sub"), &["config", "core.fsmonitor", &trap]);
        write_file(&wt, "sub/README.md", "changed\n");

        git_in(&wt, &["-c", "diff.ignoreSubmodules=dirty", "diff", "HEAD"]);
        assert_eq!(ran(&marker), ["fsmonitor"], "the trap is armed");

        let sealed = Sealed::open(&wt, soon()).unwrap();
        assert_eq!(says(&sealed, &["diff", "--raw", "HEAD"]), "");
        says(&sealed, &["ls-files", "--others", "--exclude-standard"]);
        assert_eq!(ran(&marker), [""; 0]);
    }

    /// Git gives an object that is there already a new time instead of writing
    /// it, in the directory in which it finds it.
    #[test]
    fn test_storing_what_the_repository_has_leaves_its_objects_as_old_as_they_are() {
        let repo = TempRepo::new("freshen");
        let wt = repo.add_worktree("wt", "swarm/freshen");
        let objects = repo.root().join(".git/objects");
        let store = ["hash-object", "-w", "--stdin"];

        let old = make_old(&objects);
        cli::run_with_stdin(&args_in(&wt, &store), b"hello\n", READ_TIMEOUT).unwrap();
        // Without what the index remembers of the trees that were written.
        git_in(&wt, &["read-tree", "--empty"]);
        let entry = format!(
            "100644,{},README.md",
            git_in(&wt, &["rev-parse", "HEAD:README.md"]).stdout_trimmed()
        );
        let put_back = ["update-index", "--add", "--cacheinfo", &entry];
        git_in(&wt, &put_back);
        git_in(&wt, &["write-tree"]);
        let touched = times_below(&objects)
            .iter()
            .zip(&old)
            .filter(|(now, then)| now != then)
            .count();
        assert_eq!(
            touched, 2,
            "the control: the blob and the tree get new times"
        );

        let old = make_old(&objects);
        let sealed = Sealed::open(&wt, soon()).unwrap();
        let mut names = Vec::new();
        for text in [b"hello\n".as_slice(), b"new\n"] {
            let stored = sealed.run(&store, Some(text), 100).unwrap().output;
            let name = stored.stdout_trimmed();
            assert_eq!(says(&sealed, &["cat-file", "-t", &name]), "blob");
            names.push(name);
        }
        sealed.forget_index().unwrap();
        says(&sealed, &put_back);
        let tree = says(&sealed, &["write-tree", "--missing-ok"]);
        assert_eq!(
            tree,
            git_in(&wt, &["rev-parse", "HEAD^{tree}"]).stdout_trimmed()
        );
        assert_eq!(
            names[0],
            git_in(&wt, &["rev-parse", "HEAD:README.md"]).stdout_trimmed()
        );
        assert_eq!(times_below(&objects), old);
    }

    /// Makes `repo` a partial clone whose index cannot be loaded without a
    /// fetch, and the fetch a program that writes into the returned file.
    ///
    /// The index is sparse and has one entry for the folder `out`, whose tree is
    /// missing, and `index.sparse=false` makes git load it in full. That setting
    /// is the worktree's: one of the repository loses to what `sparse-checkout`
    /// wrote there.
    fn arm_fetch(repo: &TempRepo) -> PathBuf {
        repo.write("in/a.txt", "one\n");
        repo.write("out/b.txt", "one\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-m", "two folders"]);
        repo.git(&["sparse-checkout", "init", "--cone", "--sparse-index"]);
        repo.git(&["sparse-checkout", "set", "in"]);
        let tree = missing_tree(repo);
        let (dir, file) = tree.split_at(2);
        fs::remove_file(repo.root().join(".git/objects").join(dir).join(file)).unwrap();

        let marker = repo.base().join("ran.txt");
        let fetch = format!(
            "echo fetch >> '{}'; false",
            marker.display().to_string().replace('\\', "/")
        );
        let nowhere = repo.base().join("nowhere").display().to_string();
        for setting in [
            &["core.repositoryFormatVersion", "1"][..],
            &["extensions.partialClone", "p"],
            &["remote.p.url", &nowhere],
            &["remote.p.promisor", "true"],
            &["remote.p.uploadpack", &fetch],
            &["--worktree", "index.sparse", "false"],
        ] {
            repo.git(&[&["config"], setting].concat());
        }
        marker
    }

    /// The tree that [`arm_fetch`] takes away.
    fn missing_tree(repo: &TempRepo) -> String {
        repo.git(&["rev-parse", "HEAD:out"]).stdout_trimmed()
    }

    /// In a partial clone git fetches an object that is missing, by a program
    /// that the repository names, and loading the index can be enough for it.
    #[test]
    fn test_a_missing_object_is_not_fetched() {
        for protocol in [None, Some("protocol.file.allow"), Some("protocol.allow")] {
            let repo = TempRepo::new("lazy");
            let marker = arm_fetch(&repo);
            if let Some(key) = protocol {
                repo.git(&["config", key, "always"]);
            }
            let plain = args_in(repo.root(), &["ls-files"]);
            cli::run(&plain, READ_TIMEOUT).unwrap();
            assert_eq!(ran(&marker), ["fetch"], "the trap is armed: {protocol:?}");

            repo.write("in/a.txt", "two\n");
            repo.write("new.txt", "new\n");
            let sealed = Sealed::open(repo.root(), soon()).unwrap();
            assert_eq!(ran(&marker), [""; 0], "{protocol:?}");
            assert_eq!(says(&sealed, &["diff", "--name-only"]), "in/a.txt");
            let others = ["ls-files", "--others", "--exclude-standard"];
            assert_eq!(says(&sealed, &others), "new.txt");
            let tree = missing_tree(&repo);
            let entry = format!("040000,{tree},out/");
            for read in [
                &["diff", "HEAD"][..],
                &["ls-files", "--stage"],
                &["cat-file", "-e", &tree],
                &["cat-file", "blob", "HEAD:out/b.txt"],
                &["hash-object", "-w", "in/a.txt"],
                &["update-index", "--add", "--cacheinfo", &entry],
                &["write-tree", "--missing-ok"],
            ] {
                // Without the tree some of them fail, which is their right.
                sealed.run(read, None, 100_000).unwrap();
                assert_eq!(ran(&marker), [""; 0], "{protocol:?} {read:?}");
            }
        }
    }

    /// Were a question to load the index after all, nothing would be fetched.
    #[test]
    fn test_a_question_that_loads_the_index_fetches_nothing_either() {
        let repo = TempRepo::new("lazy-ask");
        let marker = arm_fetch(&repo);
        repo.git(&["config", "protocol.file.allow", "always"]);
        let list = ["ls-files"];
        cli::run(&args_in(repo.root(), &list), READ_TIMEOUT).unwrap();
        assert_eq!(ran(&marker), ["fetch"], "the trap is armed");

        assert!(ask(repo.root(), soon(), &list).unwrap().success());
        assert_eq!(ran(&marker), [""; 0]);

        for one in no_fetch() {
            let bounds = Bounds {
                env: Env::Also(std::slice::from_ref(&one)),
                stdin: None,
                max_stdout: 1000,
                timeout: READ_TIMEOUT,
            };
            cli::run_bounded(&args_in(repo.root(), &list), &bounds).unwrap();
            assert_eq!(ran(&marker), [""; 0], "{one:?} is enough");
        }
    }

    /// A folder `path` in `worktree` with a file in it, and with a `.git` that
    /// leads to a repository beside `repo` whose `HEAD` is no commit of `repo`.
    /// What git says of the folder then shows whether git looked there.
    fn put_repository(repo: &TempRepo, worktree: &Path, path: &str) {
        let elsewhere = repo.base().join("elsewhere");
        if !elsewhere.exists() {
            fs::create_dir(&elsewhere).unwrap();
            git_in(&elsewhere, &["init", "-b", "main"]);
            let who = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
            let commit = ["commit", "--allow-empty", "-m", "elsewhere"];
            git_in(&elsewhere, &[&who[..], &commit].concat());
        }
        let git_dir = elsewhere.join(".git").display().to_string();
        let leads = format!("gitdir: {}\n", git_dir.replace('\\', "/"));
        write_file(worktree, &format!("{path}/.git"), &leads);
        write_file(worktree, &format!("{path}/in.txt"), "in\n");
    }

    /// What plain git says with the setting that the private configuration has.
    fn plain_diff(worktree: &Path) -> String {
        let args = ["-c", "core.sparseCheckout=true", "diff", "--raw", "HEAD"];
        String::from_utf8(git_in(worktree, &args).stdout).unwrap()
    }

    /// Git does not open the `.git` of a submodule, however its index holds it.
    #[test]
    fn test_no_submodule_is_looked_into() {
        for shape in [
            "version 2",
            "version 4",
            "split",
            "skipped",
            "folded",
            "unmerged",
        ] {
            let repo = TempRepo::new("module");
            let commit = repo.git(&["rev-parse", "HEAD"]).stdout_trimmed();
            let link = format!("160000,{commit},out/sub");
            repo.git(&["update-index", "--add", "--cacheinfo", &link]);
            repo.git(&["commit", "-m", "a submodule"]);
            match shape {
                "version 4" => drop(repo.git(&["update-index", "--index-version", "4"])),
                "split" => drop(repo.git(&["update-index", "--split-index"])),
                "skipped" => drop(repo.git(&["update-index", "--skip-worktree", "out/sub"])),
                "folded" => {
                    // One entry of a sparse index for the folder that has it.
                    let oid = |what| repo.git(&["rev-parse", what]).stdout_trimmed();
                    let mut index = b"DIRC\0\0\0\x03\0\0\0\x02".to_vec();
                    index.extend(index_entry("README.md", &oid("HEAD:README.md")));
                    let mut folder = index_entry("out/", &oid("HEAD:out"));
                    folder[24..28].copy_from_slice(&0o040_000_u32.to_be_bytes());
                    // "More flags" and, of these, "skip worktree".
                    folder[60] |= 0x40;
                    folder.truncate(66);
                    folder.splice(62..62, [0x40, 0]);
                    folder.resize(72, 0);
                    index.extend(folder);
                    index.extend(b"sdir\0\0\0\0");
                    index.extend([0; 20]);
                    fs::write(repo.root().join(".git/index"), index).unwrap();
                }
                "unmerged" => {
                    let sides = [1, 2, 3].map(|side| format!("160000 {commit} {side}\tout/sub\n"));
                    let nothing = format!("0 {} 0\tout/sub\n", "0".repeat(40));
                    let list = [nothing, sides.concat()].concat();
                    let add = args_in(repo.root(), &["update-index", "--index-info"]);
                    let added = cli::run_with_stdin(&add, list.as_bytes(), READ_TIMEOUT).unwrap();
                    assert!(added.success(), "{}", added.stderr);
                }
                _ => {}
            }
            put_repository(&repo, repo.root(), "out/sub");
            let control = plain_diff(repo.root());
            assert!(
                control.contains(" 160000 ") && control.contains(" M\tout/sub"),
                "the control, {shape}: {control}"
            );

            let sealed = Sealed::open(repo.root(), soon()).unwrap();
            let said = says(&sealed, &["diff", "--raw", "HEAD"]);
            assert!(!said.contains(" M\t"), "{shape}: {said}");
            assert_eq!(said.contains(" U\t"), shape == "unmerged", "{shape}");
            let others = ["ls-files", "--others", "--exclude-standard"];
            assert_eq!(says(&sealed, &others), "", "{shape}");
        }
    }

    /// The refresh does not look there either, which comes before the marks: it
    /// would fail over the references of this submodule.
    #[test]
    fn test_the_refresh_does_not_look_into_a_submodule() {
        let repo = TempRepo::new("module-refresh");
        put_repository(&repo, repo.root(), "sub");
        let git_dir = repo.base().join("elsewhere/.git");
        fs::remove_file(git_dir.join("refs/heads/main")).unwrap();
        fs::write(git_dir.join("packed-refs"), "no reference\n").unwrap();
        let commit = repo.git(&["rev-parse", "HEAD"]).stdout_trimmed();
        let link = format!("160000,{commit},sub");
        repo.git(&["update-index", "--add", "--cacheinfo", &link]);

        let refresh = args_in(repo.root(), &["update-index", "-q", "--really-refresh"]);
        let control = cli::run(&refresh, READ_TIMEOUT).unwrap();
        assert!(control.stderr.contains("packed-refs"), "{}", control.stderr);
        assert!(Sealed::open(repo.root(), soon()).is_ok());
    }

    /// Nor does taking a name out of the index, which comes before both: this
    /// submodule would make it fail in the same way.
    #[test]
    fn test_a_name_leaves_the_index_without_a_look_into_a_submodule() {
        for split in ["--no-split-index", "--split-index"] {
            let repo = TempRepo::new("module-led-away");
            repo.write("d/a.txt", "one\n");
            repo.git(&["add", "."]);
            put_repository(&repo, repo.root(), "sub");
            let git_dir = repo.base().join("elsewhere/.git");
            fs::remove_file(git_dir.join("refs/heads/main")).unwrap();
            fs::write(git_dir.join("packed-refs"), "no reference\n").unwrap();
            let commit = repo.git(&["rev-parse", "HEAD"]).stdout_trimmed();
            let link = format!("160000,{commit},sub");
            repo.git(&["update-index", split, "--add", "--cacheinfo", &link]);
            let away = repo.base().join("away");
            fs::rename(repo.root().join("d"), &away).unwrap();
            link_dir(&away, &repo.root().join("d"));

            let sealed = Sealed::open(repo.root(), soon()).unwrap();
            assert_eq!(says(&sealed, &["ls-files"]), "README.md\nsub", "{split}");
            let is_empty = false;
            let path = "sub".to_owned();
            assert_eq!(sealed.submodules(), [Submodule { path, is_empty }]);
        }
    }

    /// Where the index has a file and a folder stands now, git looks whether that
    /// is a repository, unless the entry is gone.
    #[test]
    fn test_a_folder_in_the_place_of_a_file_is_not_looked_into() {
        let repo = TempRepo::new("folder");
        let blob = repo.git(&["rev-parse", "HEAD:README.md"]).stdout_trimmed();
        let mut names = vec!["dir/x", "y"];
        if cfg!(unix) {
            names.push("z: needs update\nz");
        }
        let list: Vec<String> = names
            .iter()
            .map(|name| format!("100644 {blob}\t{name}\0"))
            .collect();
        let add = args_in(repo.root(), &["update-index", "-z", "--index-info"]);
        let added = cli::run_with_stdin(&add, list.concat().as_bytes(), READ_TIMEOUT).unwrap();
        assert!(added.success(), "{}", added.stderr);
        repo.git(&["commit", "-m", "files"]);
        for name in &names {
            put_repository(&repo, repo.root(), name);
        }
        let folders = |said: &str| said.matches(":100644 160000 ").count();
        let control = plain_diff(repo.root());
        assert_eq!(folders(&control), names.len(), "the control: {control}");

        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        let said = says(&sealed, &["diff", "--raw", "HEAD"]);
        assert_eq!(folders(&said), 0, "{said}");
        assert_eq!(said.matches(" D\t").count(), names.len(), "{said}");
    }

    /// Not even if the index says that the file is unchanged, for which a plain
    /// refresh does not look at it.
    #[test]
    fn test_a_folder_in_the_place_of_an_assumed_file_is_not_looked_into() {
        let repo = TempRepo::new("folder-assumed");
        repo.git(&["update-index", "--assume-unchanged", "README.md"]);
        fs::remove_file(repo.root().join("README.md")).unwrap();
        put_repository(&repo, repo.root(), "README.md");
        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        let said = says(&sealed, &["diff", "--raw", "HEAD"]);
        assert!(said.ends_with(" D\tREADME.md"), "{said}");

        repo.git(&["update-index", "--no-assume-unchanged", "README.md"]);
        let control = plain_diff(repo.root());
        assert!(control.contains(" 160000 "), "the control: {control}");
    }

    /// Each directory that is looked at is kept with its whole path, so one name
    /// with thousands of parts must not have them all looked at.
    #[test]
    fn test_no_more_directories_are_kept_than_are_there() {
        let repo = TempRepo::new("folders-deep");
        repo.write("d/a.txt", "one\n");
        let root = repo.root().canonicalize().unwrap();
        let mut folders = Folders::of(repo.root(), root, soon());
        let name = format!("d/{}f", "a/".repeat(2000));
        assert!(!folders.has_one_or_a_link_above(name.as_bytes()).unwrap());
        assert_eq!(
            folders.known.len(),
            2,
            "`d`, and the first that is not there"
        );

        // The end of a name that is behind a link is not looked for.
        link_dir(&repo.root().join("d"), &repo.root().join("link"));
        assert!(folders.has_one_or_a_link_above(b"link/a.txt").unwrap());
        assert!(!folders.has_one_or_a_link_above(b"d/a.txt").unwrap());
    }

    /// Nor is one that git finds by a name that it writes another way: it cannot
    /// take such an entry out, and says nothing.
    #[test]
    fn test_a_name_that_git_writes_another_way_is_no_answer() {
        let repo = TempRepo::new("another-way");
        let blob = repo.git(&["rev-parse", "HEAD:README.md"]).stdout_trimmed();
        put_repository(&repo, repo.root(), "d/f");
        put_repository(&repo, repo.root(), "f0");
        let mut names = vec!["d//f", "d/./f", "./f0"];
        if cfg!(windows) {
            names.push(r"d\f");
        }
        for name in names {
            fs::write(repo.root().join(".git/index"), index_of(name, &blob)).unwrap();
            let control = plain_diff(repo.root());
            assert!(control.contains(" 160000 "), "the control: {control}");
            let forget = ["update-index", "--force-remove", name];
            assert_eq!(repo.git(&forget).stderr, "", "{name}");
            let left = repo.git(&["ls-files"]).stdout_trimmed();
            assert!(!left.is_empty(), "git did not find {name}");
            assert_matches!(
                Sealed::open(repo.root(), soon()),
                Err(AppError::Git(reason)) if reason.contains("an entry's name"),
                "{name}"
            );
        }
    }

    /// Git says nothing of an entry that it does not find. Here it does not
    /// because the entries are not in order.
    #[test]
    fn test_that_a_name_is_out_of_the_index_is_looked_at() {
        let repo = TempRepo::new("still-there");
        let blob = repo.git(&["rev-parse", "HEAD:README.md"]).stdout_trimmed();
        let (sealed, _) = Sealed::assemble(repo.root(), soon(), MAX_PIECE).unwrap();
        let put = |names: [&str; 3]| {
            let mut index = b"DIRC\0\0\0\x02\0\0\0\x03".to_vec();
            index.extend(names.iter().flat_map(|name| index_entry(name, &blob)));
            index.extend([0; 20]);
            fs::write(sealed.dir().join("index"), index).unwrap();
        };
        put(["a", "b", "c"]);
        sealed.take_out(b"a\0c\0").unwrap();
        assert_eq!(says(&sealed, &["ls-files"]), "b");
        put(["b", "c", "a"]);
        assert_matches!(
            sealed.take_out(b"a\0"),
            Err(AppError::Git(reason)) if reason.contains("did not take a name out")
        );

        // The same entries in the shared part, whose name is its checksum.
        let of_two = |count: u8, rest: &[u8]| {
            let head = b"DIRC\0\0\0\x02\0\0\0";
            [&head[..], &[count], rest, &[7; 20]].concat()
        };
        let entries = ["b", "c", "a"].map(|name| index_entry(name, &blob));
        // Two bitmaps of no bits, in one word each: none is gone, none is new.
        let bitmap = [[0; 4], [0, 0, 0, 1], [0; 4], [0; 4], [0; 4]].concat();
        let link = [&b"link\0\0\0\x3C"[..], &[7; 20], &bitmap, &bitmap].concat();
        let shared = format!("sharedindex.{}", "07".repeat(20));
        fs::write(sealed.dir().join(shared), of_two(3, &entries.concat())).unwrap();
        fs::write(sealed.dir().join("index"), of_two(0, &link)).unwrap();
        assert_eq!(says(&sealed, &["ls-files"]), "b\nc\na", "the control");
        assert_matches!(
            sealed.take_out(b"a\0"),
            Err(AppError::Git(reason)) if reason.contains("did not take a name out")
        );
    }

    /// A small index can have many long names that lead away.
    #[test]
    fn test_the_names_that_lead_away_are_bounded_together() {
        let repo = TempRepo::new("names-held");
        let out = repo.base().join("out");
        fs::create_dir(&out).unwrap();
        link_dir(&out, &repo.root().join("d"));
        let mut astray = Astray::of(repo.root().to_owned(), soon());
        astray.held = Room::new(1000);
        let name = format!("d/{}", "a".repeat(400));
        astray.look_at(name.as_bytes()).unwrap();
        astray.look_at(name.as_bytes()).unwrap();
        let error = astray.look_at(name.as_bytes()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::FileTooLarge);
        assert!(
            astray.look_at(b"README.md").is_ok(),
            "nothing is kept of it"
        );
    }

    /// The names of a large index are looked for only as long as the read lasts.
    #[test]
    fn test_the_names_of_an_index_are_not_looked_for_after_the_end() {
        let repo = TempRepo::new("names-late");
        let index = repo.root().join(".git/index");
        let copy = repo.base().join("copy");
        fs::copy(&index, &copy).unwrap();
        let read = |until| {
            let mut astray = Astray::of(repo.root().to_owned(), soon());
            read_copy(&copy, &index, false, until, &mut astray)
        };
        assert_matches!(read(soon()), Ok(None));
        assert_matches!(read(Instant::now()), Err(AppError::GitTimeout { .. }));

        let (mut sealed, _) = Sealed::assemble(repo.root(), soon(), MAX_PIECE).unwrap();
        assert!(sealed.in_time().is_ok());
        sealed.until = Instant::now();
        assert_matches!(sealed.in_time(), Err(AppError::GitTimeout { .. }));
    }

    /// The side of a merge that git finds a folder for is no other than a file.
    #[test]
    fn test_a_folder_in_the_place_of_an_unmerged_file_is_not_looked_into() {
        let repo = TempRepo::new("folder-unmerged");
        let blob = repo.git(&["rev-parse", "HEAD:README.md"]).stdout_trimmed();
        let sides = [1, 2, 3].map(|side| format!("100644 {blob} {side}\tf\n"));
        let add = args_in(repo.root(), &["update-index", "--index-info"]);
        let added = cli::run_with_stdin(&add, sides.concat().as_bytes(), READ_TIMEOUT).unwrap();
        assert!(added.success(), "{}", added.stderr);
        put_repository(&repo, repo.root(), "f");
        let control = plain_diff(repo.root());
        assert!(control.contains(" 160000 "), "the control: {control}");
        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        assert_eq!(says(&sealed, &["diff", "--raw", "HEAD"]), "");
    }

    /// Without the whole refresh nobody knows what is a folder now.
    #[test]
    fn test_a_refresh_that_failed_or_was_cut_is_no_answer() {
        let repo = TempRepo::new("refresh");
        repo.write("README.md", "changed\n");
        let sealed = || Sealed::assemble(repo.root(), soon(), MAX_PIECE).unwrap().0;
        assert!(sealed().settle(MAX_REFRESH).is_ok());
        assert_matches!(sealed().settle(5), Err(AppError::ThreadRead(why)) if why == TOO_MANY);
        let mut locked = sealed();
        fs::write(locked.dir().join("index.lock"), "").unwrap();
        assert_matches!(
            locked.settle(MAX_REFRESH),
            Err(AppError::Git(reason)) if reason.contains("index.lock")
        );
    }

    /// The repository's commit-graph says which tree a commit has. Git believes
    /// it, and compares a tree that the agent chose.
    #[test]
    fn test_a_forged_commit_graph_is_not_believed() {
        let repo = TempRepo::new("graph");
        let base = repo.git(&["rev-parse", "HEAD"]).stdout_trimmed();
        let bytes_of = |what: &str| {
            let oid = repo.git(&["rev-parse", what]).stdout_trimmed();
            let digits = (0..oid.len()).step_by(2);
            digits
                .map(|at| u8::from_str_radix(&oid[at..at + 2], 16).unwrap())
                .collect::<Vec<u8>>()
        };
        repo.git(&["commit-graph", "write", "--reachable"]);
        repo.write("README.md", "changed\n");
        repo.git(&["commit", "-am", "work"]);
        let path = repo.root().join(".git/objects/info/commit-graph");
        let mut graph = fs::read(&path).unwrap();
        let honest = bytes_of(&format!("{base}^{{tree}}"));
        let mut places = graph.windows(20).enumerate();
        let (at, _) = places.find(|(_, oid)| *oid == honest).unwrap();
        graph[at..at + 20].copy_from_slice(&bytes_of("HEAD^{tree}"));
        fs::remove_file(&path).unwrap();
        fs::write(&path, graph).unwrap();

        let changed = ["diff", "--name-only", &base];
        let plain = repo.git(&changed).stdout_trimmed();
        assert_eq!(plain, "", "the control: git believes it");
        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        assert_eq!(says(&sealed, &changed), "README.md");
    }

    #[test]
    fn test_an_old_git_is_not_asked_for_what_it_does_not_know_on_windows() {
        let may = |version| lists_in_place(&GitCapability::Available { version });
        assert!(!may((2, 32, 0)) && !may((2, 54, 9)));
        assert!(may((2, 55, 0)) && may((3, 0, 0)));
        let reason = String::new();
        assert!(!lists_in_place(&GitCapability::Unavailable { reason }));
        assert!(may_list_others(), "the git of this test is a newer one");
    }

    /// The same where only Windows finds a folder by the name, or finds it
    /// behind a junction.
    #[cfg(windows)]
    #[test]
    fn test_a_folder_that_only_windows_finds_is_not_looked_into() {
        let repo = TempRepo::new("folder-windows");
        let blob = repo.git(&["rev-parse", "HEAD:README.md"]).stdout_trimmed();
        put_repository(&repo, repo.base(), "out/f");
        let list = [&b"d/f"[..], b"j", b"k\xe9"].map(|name| {
            let entry = format!("100644 {blob}\t").into_bytes();
            [&entry, name, b"\0"].concat()
        });
        let add = args_in(repo.root(), &["update-index", "-z", "--index-info"]);
        let added = cli::run_with_stdin(&add, &list.concat(), READ_TIMEOUT).unwrap();
        assert!(added.success(), "{}", added.stderr);
        repo.git(&["commit", "-m", "files"]);
        link_dir(&repo.base().join("out"), &repo.root().join("d"));
        link_dir(&repo.base().join("out/f"), &repo.root().join("j"));
        // Git takes this byte, which is no UTF-8, for the character of its number.
        put_repository(&repo, repo.root(), "k\u{e9}");
        let control = plain_diff(repo.root());
        assert_eq!(control.matches(" 160000 ").count(), 3, "{control}");
        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        let said = says(&sealed, &["diff", "--raw", "HEAD"]);
        assert_eq!(said.matches(" D\t").count(), 3, "{said}");

        // Git does not take such a name out, so there is no answer.
        put_repository(&repo, repo.root(), "x");
        fs::write(repo.root().join(".git/index"), index_of("x.", &blob)).unwrap();
        let control = cli::run(&args_in(repo.root(), &["diff"]), READ_TIMEOUT).unwrap();
        assert!(control.stderr.contains("x./.git"), "{}", control.stderr);
        assert_matches!(
            Sealed::open(repo.root(), soon()),
            Err(AppError::Git(reason)) if reason.contains("Ignoring path")
        );
    }

    /// A repository that git does not know names a directory that it shares with
    /// others, and git looks there before it calls the folder a repository.
    #[test]
    fn test_the_shared_directory_of_another_repository_is_not_looked_for() {
        let repo = TempRepo::new("common");
        for below in ["objects", "refs"] {
            fs::create_dir_all(repo.root().join("new/.git").join(below)).unwrap();
        }
        repo.write("new/.git/HEAD", "ref: refs/heads/main\n");
        repo.write("new/.git/commondir", "../../nowhere\n");
        repo.write("new/in.txt", "in\n");
        let others = ["ls-files", "--others", "--exclude-standard"];
        assert_eq!(
            repo.git(&others).stdout_trimmed(),
            "new/in.txt",
            "the control: nothing is there, so this is no repository"
        );
        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        assert_eq!(says(&sealed, &others), "new/");
    }

    /// An index that cannot be read hides what it says, so nothing is compared.
    #[test]
    fn test_a_broken_index_or_one_without_its_shared_part_is_no_answer() {
        let repo = TempRepo::new("broken-index");
        // A linked worktree has both parts in its own directory.
        let wt = repo.add_worktree("wt", "swarm/broken-index");
        git_in(&wt, &["update-index", "--split-index"]);
        let which = ["rev-parse", "--path-format=absolute", "--shared-index-path"];
        let shared = PathBuf::from(git_in(&wt, &which).stdout_trimmed());
        assert!(Sealed::open(&wt, soon()).is_ok());
        fs::remove_file(&shared).unwrap();
        assert_matches!(
            Sealed::open(&wt, soon()),
            Err(AppError::Git(reason)) if reason.contains("is missing")
        );
        fs::create_dir(&shared).unwrap();
        assert!(Sealed::open(&wt, soon()).is_err());

        let index = shared.with_file_name("index");
        let whole = fs::read(&index).unwrap();
        fs::write(&index, &whole[..whole.len() - 30]).unwrap();
        assert_matches!(
            Sealed::open(&wt, soon()),
            Err(AppError::Git(reason)) if reason.contains("is not a git index")
        );
    }

    /// An index of version 2 with one entry of its own for `path`, and no
    /// checksum, which git does not look at.
    fn index_of(path: &str, blob: &str) -> Vec<u8> {
        let mut index = b"DIRC\0\0\0\x02\0\0\0\x01".to_vec();
        index.extend(index_entry(path, blob));
        index.extend([0; 20]);
        index
    }

    /// The entry of a plain file, with a first byte that is not zero.
    fn index_entry(path: &str, blob: &str) -> Vec<u8> {
        let mut entry = vec![1];
        entry.resize(24, 0);
        entry.extend(0o100_644_u32.to_be_bytes());
        entry.resize(40, 0);
        let oid = (0..blob.len()).step_by(2);
        entry.extend(oid.map(|at| u8::from_str_radix(&blob[at..at + 2], 16).unwrap()));
        entry.extend(u16::try_from(path.len()).unwrap().to_be_bytes());
        entry.extend(path.bytes());
        entry.resize((entry.len() + 1).next_multiple_of(8), 0);
        entry
    }

    /// Git compares whatever file an entry of the index names, also one outside
    /// the worktree, and on Windows one of another machine.
    #[test]
    fn test_an_index_that_names_a_file_outside_the_worktree_is_no_answer() {
        let repo = TempRepo::new("outside");
        write_file(repo.base(), "secret.txt", "SECRET\n");
        let blob = repo.git(&["rev-parse", "HEAD:README.md"]).stdout_trimmed();
        let index = repo.root().join(".git/index");
        let mut secret = repo.base().join("secret.txt");
        if cfg!(unix) {
            // Git does not follow a link on the way to a file, and the temp directory
            // of macOS is behind one.
            secret = secret.canonicalize().unwrap();
        }
        let absolute = secret.display().to_string();
        for name in ["../secret.txt", &absolute] {
            fs::write(&index, index_of(name, &blob)).unwrap();
            let plain = String::from_utf8(repo.git(&["diff"]).stdout).unwrap();
            assert!(plain.contains("+SECRET"), "the control: {plain}");
            assert_matches!(
                Sealed::open(repo.root(), soon()),
                Err(AppError::Git(reason)) if reason.contains("leads out"),
                "{name}"
            );
        }

        // The same in the shared part of a split index.
        repo.git(&["read-tree", "HEAD"]);
        repo.git(&["update-index", "--split-index"]);
        let which = ["rev-parse", "--path-format=absolute", "--shared-index-path"];
        let shared = PathBuf::from(repo.git(&which).stdout_trimmed());
        assert!(Sealed::open(repo.root(), soon()).is_ok());
        fs::write(&shared, index_of("../secret.txt", &blob)).unwrap();
        assert_matches!(
            Sealed::open(repo.root(), soon()),
            Err(AppError::Git(reason)) if reason.contains("leads out")
        );
    }

    /// A large index can say where its entries are for a git that reads them
    /// with several threads (`IEOT`), and it can say something else there than
    /// it has. Git must read the entries that were checked.
    #[test]
    fn test_a_large_index_has_no_other_entries_for_git_than_for_us() {
        /// Enough for four threads, by git's own count.
        const ENTRIES: usize = 40_000;
        let repo = TempRepo::new("two-lists");
        write_file(repo.base(), "secret.txt", "SECRET\n");
        let blob = repo.git(&["rev-parse", "HEAD:README.md"]).stdout_trimmed();
        repo.git(&["config", "index.threads", "2"]);
        let list: Vec<String> = (0..ENTRIES)
            .map(|at| format!("100644 {blob}\td{:03}/{at:05}\n", at / 100))
            .collect();
        let add = args_in(repo.root(), &["update-index", "--index-info"]);
        let added = cli::run_with_stdin(&add, list.concat().as_bytes(), CREATE_TIMEOUT).unwrap();
        assert!(added.success(), "{}", added.stderr);
        // Writes the list of trees, which has room for an entry.
        repo.git(&["write-tree"]);

        // Unix looks for `z` itself before it goes up from there.
        fs::create_dir(repo.root().join("z")).unwrap();
        let path = repo.root().join(".git/index");
        let mut index = fs::read(&path).unwrap();
        let find = |index: &[u8], signature: &[u8]| {
            let at = index.windows(4).rposition(|four| four == signature);
            at.expect("the extension is written")
        };
        let hidden = find(&index, b"TREE") + 8;
        let entry = index_entry("z/../../secret.txt", &blob);
        index[hidden..hidden + entry.len()].copy_from_slice(&entry);
        // A size, a version, and for each of two blocks its place and its length.
        let blocks = find(&index, b"IEOT") + 4;
        let number =
            |index: &[u8], at: usize| u32::from_be_bytes(index[at..at + 4].try_into().unwrap());
        assert_eq!(number(&index, blocks), 4 + 2 * 8, "two blocks");
        let first = number(&index, blocks + 12) + number(&index, blocks + 20) - 1;
        for (at, value) in [(12, first), (16, u32::try_from(hidden).unwrap()), (20, 1)] {
            index[blocks + at..blocks + at + 4].copy_from_slice(&value.to_be_bytes());
        }
        fs::write(&path, &index).unwrap();

        let changed = ["diff", "--diff-filter=M"];
        let threads = [&["-c", "index.threads=4"][..], &changed].concat();
        let plain = String::from_utf8(repo.git(&threads).stdout).unwrap();
        assert!(plain.contains("+SECRET"), "the control: {plain}");
        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        assert_eq!(says(&sealed, &changed), "");
        // Git's own default, though its documentation names another one.
        assert_eq!(says(&sealed, &["config", "index.threads"]), "1");
    }

    /// Only a regular file is copied, and nothing that is none makes a read
    /// wait: a pipe would, for a writer that never comes.
    #[cfg(unix)]
    #[test]
    fn test_an_index_that_is_a_link_or_a_pipe_is_refused_at_once() {
        let repo = TempRepo::new("no-file");
        repo.git(&["update-index", "--split-index"]);
        let which = ["rev-parse", "--path-format=absolute", "--shared-index-path"];
        let shared = PathBuf::from(repo.git(&which).stdout_trimmed());
        for part in [shared.with_file_name("index"), shared] {
            let aside = part.with_extension("aside");
            fs::rename(&part, &aside).unwrap();
            let refuses = |what: &str| {
                let (send, opened) = std::sync::mpsc::channel();
                let root = repo.root().to_path_buf();
                std::thread::spawn(move || send.send(Sealed::open(&root, soon()).map(drop)));
                let opened = opened
                    .recv_timeout(READ_TIMEOUT)
                    .unwrap_or_else(|_| panic!("{} waits", part.display()));
                assert_matches!(
                    opened,
                    Err(AppError::Git(reason)) if reason.contains(what),
                    "{}", part.display()
                );
                fs::remove_file(&part).unwrap();
            };
            // Git itself reads through the link.
            std::os::unix::fs::symlink(&aside, &part).unwrap();
            assert_eq!(repo.git(&["ls-files"]).stdout_trimmed(), "README.md");
            refuses("it is a link, which is not followed");
            let made = std::process::Command::new("mkfifo").arg(&part).status();
            assert!(made.unwrap().success());
            refuses("is not a regular file");
            fs::rename(&aside, &part).unwrap();
        }
        assert!(Sealed::open(repo.root(), soon()).is_ok());
    }

    #[test]
    fn test_what_the_index_hides_is_compared_all_the_same() {
        let repo = TempRepo::new("hidden");
        let wt = repo.add_worktree("wt", "swarm/hidden");
        for name in ["assumed.txt", "skipped.txt"] {
            write_file(&wt, name, "one\n");
        }
        git_in(&wt, &["add", "."]);
        git_in(&wt, &["commit", "-m", "two files"]);
        git_in(&wt, &["update-index", "--assume-unchanged", "assumed.txt"]);
        git_in(&wt, &["update-index", "--skip-worktree", "skipped.txt"]);
        for name in ["assumed.txt", "skipped.txt"] {
            write_file(&wt, name, "changed\n");
        }
        assert!(
            git_in(&wt, &["diff", "--name-only", "HEAD"])
                .stdout
                .is_empty(),
            "git itself is told nothing"
        );
        let sealed = Sealed::open(&wt, soon()).unwrap();
        let names = ["diff", "--name-only", "HEAD"];
        assert_eq!(says(&sealed, &names), "assumed.txt\nskipped.txt");

        for name in ["assumed.txt", "skipped.txt"] {
            fs::remove_file(wt.join(name)).unwrap();
        }
        let plain = git_in(&wt, &["diff", "--name-only", "HEAD"]);
        assert_eq!(plain.stdout_trimmed(), "", "nor of files that are gone");
        let sealed = Sealed::open(&wt, soon()).unwrap();
        // As a sparse checkout has it, which cannot be told from this one.
        assert_eq!(says(&sealed, &names), "assumed.txt");
    }

    /// Git writes no index that is split and has an entry for a whole folder. In
    /// such a one the own part could give a folder of the shared part another tree,
    /// in an entry that has no name.
    #[test]
    fn test_a_split_index_with_a_folder_is_no_answer() {
        let repo = TempRepo::new("split-folder");
        repo.write("in/a.txt", "one\n");
        repo.write("out/b.txt", "one\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-m", "two folders"]);
        let git_dir = repo.root().join(".git");
        let unfolded = fs::read(git_dir.join("index")).unwrap();
        repo.git(&["sparse-checkout", "init", "--cone", "--sparse-index"]);
        repo.git(&["sparse-checkout", "set", "in"]);
        let folded = fs::read(git_dir.join("index")).unwrap();
        let other = repo.git(&["rev-parse", "HEAD:in"]).stdout_trimmed();
        let count = u32::from_be_bytes(folded[8..12].try_into().unwrap());
        // The same number of entries, each for a file.
        assert_eq!(unfolded[8..12], folded[8..12]);

        // Two bitmaps of the entries of the shared part, for what is gone and for
        // what is replaced: how many bits, how many words of 64, a word that says
        // that one follows, that one, and where the first one is.
        let bitmap = |bits: u64| {
            let words = [1_u64 << 33, bits].map(u64::to_be_bytes).concat();
            [&count.to_be_bytes()[..], &[0, 0, 0, 2], &words, &[0; 4]].concat()
        };
        // The last entry, which is `out/` or `out/b.txt`, or none.
        for (parted, is_replaced) in [
            (&unfolded, false),
            (&unfolded, true),
            (&folded, false),
            (&folded, true),
        ] {
            // It is named after its checksum.
            let shared = hexadecimal(parted.last_chunk::<20>().unwrap());
            fs::write(git_dir.join(format!("sharedindex.{shared}")), parted).unwrap();
            let mut index = b"DIRC\0\0\0\x03\0\0\0".to_vec();
            index.push(u8::from(is_replaced));
            if is_replaced {
                index.extend([0; 24]);
                index.extend(0o040_000_u32.to_be_bytes());
                index.extend([0; 12]);
                index.extend(oid_bytes(&other));
                index.extend([0x40, 0, 0x40, 0]);
                index.extend([0; 8]);
            }
            let replaced = u64::from(is_replaced) << (count - 1);
            let link = [oid_bytes(&shared), bitmap(0), bitmap(replaced)].concat();
            index.extend(b"link");
            index.extend(u32::try_from(link.len()).unwrap().to_be_bytes());
            index.extend(link);
            index.extend([0; 20]);
            fs::write(git_dir.join("index"), &index).unwrap();
            let read = Sealed::open(repo.root(), soon());
            let read = read.map(|sealed| says(&sealed, &["ls-files"]));
            if parted == &unfolded && !is_replaced {
                assert_eq!(
                    read.unwrap(),
                    "README.md\nin/a.txt\nout/b.txt",
                    "the control"
                );
                continue;
            }
            // Our own refusal, before git is given the index.
            let said = "it is split, and has an entry for a whole folder";
            assert_matches!(&read, Err(AppError::Git(why)) if why.contains(said), "{read:?}");
        }
    }

    /// Git writes the trees of a sparse index that it loads, and one that is there
    /// already gets a new time, or the pack that it is in.
    #[test]
    fn test_a_sparse_index_changes_no_more_than_the_time_of_an_object() {
        let repo = TempRepo::new("sparse-times");
        repo.write("in/a.txt", "one\n");
        repo.write("out/b.txt", "one\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-m", "two folders"]);
        repo.git(&["repack", "-a", "-d"]);
        repo.git(&["sparse-checkout", "init", "--cone", "--sparse-index"]);
        repo.git(&["sparse-checkout", "set", "in"]);
        let objects = repo.root().join(".git/objects");
        make_old(&objects);
        let (bytes, times) = (bytes_below(repo.base()), times_below(repo.base()));
        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        assert_eq!(says(&sealed, &["diff", "--name-only", "HEAD"]), "");
        assert_eq!(bytes_below(repo.base()), bytes);
        for (now, then) in times_below(repo.base()).iter().zip(&times) {
            assert!(now == then || now.0.starts_with(&objects), "{now:?}");
        }
    }

    /// The index can say that a directory is as a tree of the repository has it
    /// (`TREE`), and git then does not look at its entries.
    #[test]
    fn test_a_forged_list_of_trees_hides_no_entry() {
        let repo = TempRepo::new("trees");
        repo.write("d/f.txt", "one\n");
        repo.git(&["add", "."]);
        repo.git(&["commit", "-m", "a folder"]);
        let path = repo.root().join(".git/index");
        let list = |index: &[u8]| {
            let at = index.windows(4).rposition(|four| four == b"TREE").unwrap();
            let size = u32::from_be_bytes(index[at + 4..at + 8].try_into().unwrap());
            at..at + 8 + size as usize
        };
        let old = fs::read(&path).unwrap();
        repo.write("d/f.txt", "changed\n");
        repo.git(&["add", "."]);
        repo.git(&["write-tree"]);
        let mut index = fs::read(&path).unwrap();
        let (new_list, old_list) = (list(&index), list(&old));
        index.splice(new_list, old[old_list].iter().copied());
        fs::write(&path, &index).unwrap();

        let changed = ["diff", "--cached", "--name-only", "HEAD"];
        assert_eq!(
            repo.git(&changed).stdout_trimmed(),
            "",
            "the control: git believes it"
        );
        let sealed = Sealed::open(repo.root(), soon()).unwrap();
        assert_eq!(says(&sealed, &changed), "d/f.txt");
        assert_eq!(says(&sealed, &["diff", "--name-only", "HEAD"]), "d/f.txt");
    }

    /// Git looks for the files of the index behind a link that took the place of
    /// their directory, on Windows also on another machine.
    #[test]
    fn test_the_copied_index_has_no_name_that_a_link_leads_away() {
        let repo = TempRepo::new("led-away");
        for name in ["d/e/a.txt", "d/f/a.txt", "out/a.txt", "z.txt"] {
            repo.write(name, "one\n");
        }
        repo.git(&["add", "."]);
        repo.git(&["commit", "-m", "folders"]);
        let away = repo.base().join("away");
        write_file(&away, "a.txt", "one\n");
        let replace = |name: &str| {
            fs::remove_dir_all(repo.root().join(name)).unwrap();
            link_dir(&away, &repo.root().join(name));
        };
        replace("d/e");
        let names = || {
            let (mut before, astray) = Sealed::assemble(repo.root(), soon(), MAX_PIECE).unwrap();
            before.leave_out(astray).unwrap();
            let before = says(&before, &["ls-files"]);
            let sealed = Sealed::open(repo.root(), soon()).unwrap();
            assert_eq!(says(&sealed, &["ls-files"]), before);
            before.lines().map(str::to_owned).collect::<Vec<_>>()
        };
        let left = ["README.md", "d/f/a.txt", "out/a.txt", "z.txt"];
        assert_eq!(names(), left);
        repo.git(&["update-index", "--split-index"]);
        assert_eq!(names(), left, "in the shared part");

        // In a sparse index `d` is one entry, though something is there again.
        repo.git(&["update-index", "--no-split-index"]);
        fs::remove_dir_all(repo.root().join("d")).unwrap();
        repo.git(&["sparse-checkout", "init", "--cone", "--sparse-index"]);
        repo.git(&["sparse-checkout", "set", "out"]);
        let sparse = repo.git(&["ls-files", "--sparse"]).stdout_trimmed();
        assert!(sparse.contains("d/\n"), "{sparse}");
        assert_eq!(
            names(),
            ["README.md", "d/e/a.txt", "d/f/a.txt", "out/a.txt", "z.txt"]
        );
        write_file(repo.root(), "d/f/a.txt", "one\n");
        link_dir(&away, &repo.root().join("d/e"));
        assert_eq!(names(), left, "what one entry stands for");
    }

    /// Where the time 0 is not kept, the copied index gets the latest one, and where
    /// that is not kept either there is no answer.
    #[test]
    fn test_an_index_has_no_time_or_the_latest_one() {
        let at = |seconds| SystemTime::UNIX_EPOCH + Duration::from_secs(seconds);
        let (latest, of_fat) = (at(0xFFFF_FFFE), at(315_532_800));
        let refused = || io::Error::from(io::ErrorKind::InvalidInput);
        // What a file has that was given the time 0, or the latest one.
        for (first, second, asked) in [
            (Some(at(0)), None, &[at(0)][..]),
            (None, Some(latest), &[at(0), latest]),
            (Some(of_fat), Some(latest), &[at(0), latest]),
        ] {
            let mut given = Vec::new();
            let kept = keep_no_time(|time| {
                given.push(time);
                let held = if given.len() == 1 { first } else { second };
                held.ok_or_else(refused)
            });
            assert!(kept.is_ok(), "{kept:?}");
            assert_eq!(given, asked);
        }
        for held in [None, Some(of_fat)] {
            let kept = keep_no_time(|_| held.ok_or_else(refused));
            assert_matches!(&kept, Err(AppError::Git(why)) if why.contains("temp directory"));
        }
    }

    /// The copy keeps the index's own time: a file changed in the same second is looked into.
    #[test]
    fn test_the_copied_index_is_as_old_as_the_index() {
        let repo = TempRepo::new("racy");
        let wt = repo.add_worktree("wt", "swarm/racy");
        let index = PathBuf::from(
            git_in(
                &wt,
                &["rev-parse", "--path-format=absolute", "--git-path", "index"],
            )
            .stdout_trimmed(),
        );
        let then = SystemTime::now() - Duration::from_hours(1);
        File::options()
            .write(true)
            .open(&index)
            .unwrap()
            .set_modified(then)
            .unwrap();
        let taken = private_index_time(&wt);
        assert_eq!(taken, fs::metadata(&index).unwrap().modified().unwrap());
    }

    /// Nor does it get younger when the entry of a folder is cut out of it, whose
    /// tree is missing. Then git may have more for what is longer now.
    #[test]
    fn test_a_folder_that_is_cut_out_leaves_the_index_as_old_as_it_is() {
        let repo = TempRepo::new("racy-cut");
        arm_fetch(&repo);
        let (mut sealed, astray) = Sealed::assemble(repo.root(), soon(), MAX_PIECE).unwrap();
        let index = sealed.dir().join("index");
        let then = SystemTime::now() - Duration::from_hours(1);
        let file = File::options().write(true).open(&index).unwrap();
        file.set_modified(then).unwrap();
        drop(file);
        let before = fs::metadata(&index).unwrap();
        let piece = sealed.piece;
        sealed.leave_out(astray).unwrap();
        let after = fs::metadata(&index).unwrap();
        assert!(after.len() < before.len(), "{after:?}");
        assert_eq!(after.modified().unwrap(), before.modified().unwrap());
        assert_eq!(sealed.piece, piece);
        assert_eq!(says(&sealed, &["ls-files"]), "README.md\nin/a.txt");

        // Many names that version 4 does not write in full.
        let names = (0..500).map(|at| format!("in/{}{at:03}", "x".repeat(100)));
        for name in names {
            repo.write(&name, "");
        }
        // So that git leaves the folder what it is.
        repo.git(&["config", "--worktree", "index.sparse", "true"]);
        repo.git(&["update-index", "--index-version", "4"]);
        repo.git(&["add", "in"]);
        let (mut sealed, astray) = Sealed::assemble(repo.root(), soon(), MAX_PIECE).unwrap();
        let index = sealed.dir().join("index");
        assert_eq!(fs::read(&index).unwrap()[7], 4);
        let (before, piece) = (fs::metadata(&index).unwrap().len(), sealed.piece);
        sealed.leave_out(astray).unwrap();
        let after = fs::metadata(&index).unwrap().len();
        assert!(after > before, "{after} after {before}");
        assert_eq!(sealed.piece, piece + INDEX_IN_MEMORY * (after - before));
    }

    /// Nor do the marks make it younger, once git has written it.
    #[test]
    fn test_the_marks_leave_the_index_as_old_as_it_is() {
        let repo = TempRepo::new("racy-marks");
        let commit = repo.git(&["rev-parse", "HEAD"]).stdout_trimmed();
        let link = format!("160000,{commit},sub");
        repo.git(&["update-index", "--add", "--cacheinfo", &link]);
        let (sealed, _) = Sealed::assemble(repo.root(), soon(), MAX_PIECE).unwrap();
        let index = sealed.dir().join("index");
        let then = SystemTime::now() - Duration::from_hours(1);
        let file = File::options().write(true).open(&index).unwrap();
        file.set_modified(then).unwrap();
        let written = fs::metadata(&index).unwrap().modified().unwrap();
        assert_eq!(sealed.set_marks().unwrap().submodules.len(), 1);
        assert_eq!(fs::metadata(&index).unwrap().modified().unwrap(), written);
    }

    /// A repository with SHA-256 names, and an index in two files.
    #[test]
    fn test_a_sha256_repository_with_a_split_index_is_read() {
        let (base, _guard) = temp_dir("sealed-sha256");
        git_in(&base, &["init", "-b", "main", "--object-format=sha256"]);
        for (key, value) in [
            ("user.email", "swarm-test@example.com"),
            ("user.name", "Swarm Test"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
        ] {
            git_in(&base, &["config", key, value]);
        }
        let unborn = Sealed::open(&base, soon()).unwrap();
        assert_eq!(unborn.head(), None);
        drop(unborn);

        write_file(&base, "a.txt", "one\n");
        git_in(&base, &["add", "."]);
        git_in(&base, &["commit", "-m", "a"]);
        git_in(&base, &["update-index", "--split-index"]);
        let shared = git_in(&base, &["rev-parse", "--shared-index-path"]);
        assert!(!shared.stdout_trimmed().is_empty(), "the index is split");
        write_file(&base, "a.txt", "two\n");

        let sealed = Sealed::open(&base, soon()).unwrap();
        let head = git_in(&base, &["rev-parse", "HEAD"]).stdout_trimmed();
        assert_eq!(head.len(), 64);
        assert_eq!(sealed.head(), Some(head.as_str()));
        assert_eq!(sealed.root(), base.canonicalize().unwrap());
        assert_eq!(says(&sealed, &["diff", "--name-only", "HEAD"]), "a.txt");
    }

    #[test]
    fn test_only_plain_settings_are_carried_and_an_ignore_file_never_from_the_repository() {
        let listed = b"system\0core.autocrlf\ntrue\0global\0core.excludesfile\n~/ignore\0\
            local\0core.excludesfile\n/tmp/evil\0local\0core.autocrlf\ninput\0local\0core.eol\nwhatever\0\
            local\0core.filemode\nno\0global\0core.symlinks\0";
        assert_eq!(
            carried(listed),
            [
                ("autocrlf", "input".to_owned()),
                ("excludesFile", "~/ignore".to_owned()),
                ("fileMode", "false".to_owned()),
                ("symlinks", "true".to_owned())
            ]
        );
        assert_eq!(config_value(r#"a "b" \c"#).unwrap(), r#""a \"b\" \\c""#);
        assert!(config_value("a\n[core]\nfsmonitor = evil").is_err());
    }

    /// The patch of one file is made from an index and attributes of its own.
    #[test]
    fn test_the_index_and_the_line_ends_can_be_let_go() {
        let repo = TempRepo::new("let-go");
        let wt = repo.add_worktree("wt", "swarm/let-go");
        write_file(&wt, ".gitattributes", "* text=auto\n");
        let sealed = Sealed::open(&wt, soon()).unwrap();
        assert_eq!(says(&sealed, &["ls-files"]), "README.md");
        sealed.forget_index().unwrap();
        sealed.forget_index().unwrap();
        assert_eq!(says(&sealed, &["ls-files"]), "");

        let store = |text: &[u8]| {
            let args = ["hash-object", "--stdin", "--path=a.txt"];
            let ran = sealed.run(&args, Some(text), 100).unwrap();
            ran.output.stdout_trimmed()
        };
        assert_eq!(store(b"a\r\n"), store(b"a\n"), "converted as asked for");
        sealed.keep_line_ends().unwrap();
        assert_ne!(store(b"a\r\n"), store(b"a\n"));
    }

    #[test]
    fn test_no_time_left_is_a_timeout_and_no_answer() {
        let repo = TempRepo::new("late");
        let wt = repo.add_worktree("wt", "swarm/late");
        let sealed = Sealed::open(&wt, soon()).unwrap();
        assert_matches!(
            sealed.run_within(Duration::ZERO, &["ls-files"], 1000),
            Err(AppError::GitTimeout {
                timeout: SCAN_TIMEOUT,
                ..
            })
        );
        assert!(sealed.run_within(READ_TIMEOUT, &["ls-files"], 1000).is_ok());
        let late = Sealed {
            until: Instant::now(),
            ..sealed
        };
        assert_matches!(
            late.run(&["diff", "HEAD"], None, 1000),
            Err(AppError::GitTimeout { command, .. }) if command == "diff"
        );
        assert_matches!(
            Sealed::open(&wt, Instant::now()),
            Err(AppError::GitTimeout { .. })
        );
        assert!(Sealed::open(&repo.base().join("none"), soon()).is_err());
    }

    /// Without its `.git` file it would resolve to a repository above it.
    #[test]
    fn test_a_folder_that_is_no_worktree_says_so() {
        let repo = TempRepo::new("no-worktree");
        repo.write("sub/a.txt", "a\n");
        std::fs::create_dir(repo.base().join("plain")).unwrap();
        for dir in [repo.root().join("sub"), repo.base().join("plain")] {
            assert_matches!(
                Sealed::open(&dir, soon()),
                Err(AppError::ThreadRead(reason)) if reason == NOT_A_WORKTREE
            );
        }
        // A configuration that puts the worktree somewhere else shows nothing of it.
        assert!(Sealed::open(repo.root(), soon()).is_ok());
        let elsewhere = repo.base().join("plain").display().to_string();
        repo.git(&["config", "core.worktree", &elsewhere]);
        assert_matches!(
            Sealed::open(repo.root(), soon()),
            Err(AppError::ThreadRead(reason)) if reason == NOT_A_WORKTREE
        );
    }

    /// What a crash left behind goes; what a read may still use, and what is not ours, stays.
    #[test]
    fn test_an_old_private_directory_is_swept_away_and_a_link_is_not_followed() {
        let (temp, _guard) = temp_dir("sweep");
        for name in [
            "swarm-read-old/index",
            "swarm-reader/keep",
            "out/keep",
            "swarm-read-file",
        ] {
            write_file(&temp, name, "x");
        }
        link_dir(&temp.join("out"), &temp.join("swarm-read-link"));
        sweep(&temp, SystemTime::now());
        assert!(temp.join("swarm-read-old/index").exists());
        sweep(&temp, SystemTime::now() + Duration::from_hours(2));
        assert!(!temp.join("swarm-read-old").exists());
        for kept in [
            "swarm-reader/keep",
            "out/keep",
            "swarm-read-file",
            "swarm-read-link/keep",
        ] {
            assert!(temp.join(kept).exists(), "{kept}");
        }
    }
}
