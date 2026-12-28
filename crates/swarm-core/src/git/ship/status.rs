//! Working-tree state for the ship chain: one `git status
//! --porcelain=v2 --branch -z` snapshot, and `--numstat` accounting.
//!
//! `-z` output is the only safe input: without it git C-quotes any path
//! with a space, a control or a non-ASCII byte (`"a b.txt"`,
//! `"caf\303\251.txt"`), which then matches no file on disk and slips
//! past name-based checks. With it every path is verbatim, and a
//! rename's source is its own field rather than a ` -> ` split.
//! Paths are decoded as UTF-8; a name that is not valid UTF-8 (possible
//! only on Unix) is decoded lossily and then matches no file, so
//! staging it fails rather than staging something else.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::ops::AddAssign;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use super::seal::late;
use super::{ShipError, ShipErrorKind, git, reads};
use crate::error::AppError;
use crate::git::cli::{self, Bounds, Env, READ_TIMEOUT, SCAN_TIMEOUT};
use crate::git::inside::{Known, Way, below, in_time, open_regular, read_at_most};
use crate::git::repo;
use crate::git::sealed::may_list_others;
use crate::git::sparse;

/// The largest `.git` file that git reads.
const MAX_GIT_FILE: u64 = 1024 * 1024;

/// How many links and `.git` files are followed from one to the next. Windows
/// itself follows no more links.
const MAX_LINKS: usize = 63;

/// The most that a listing of the worktree may say here.
const MAX_LISTING: usize = 256 * 1024 * 1024;

/// Refuses a worktree in which `git status`, `git add`, `git commit` or `git
/// worktree remove` would go to another machine: to compare a submodule, and to look
/// into a repository that it does not know, git opens the `.git` there and goes where
/// it leads. On Windows that can be a share, to which the user's login is offered.
/// No option of git's stops it, so this comes before the first command that looks
/// at the worktree. What is below a submodule is not looked at, because git starts
/// nothing there ([`NOT_INTO_SUBMODULES`]).
///
/// The worktree's own `.git` is not looked at here: it belongs to the repository
/// ([`crate::git::belongs`]).
///
/// What finds the folders goes nowhere that a folder says: `git ls-files --stage`
/// loads the index alone, `git ls-files --others` is told the shared directory
/// (`GIT_COMMON_DIR`), so it does not ask a folder for its own, and that it may
/// trust no repository but this one ([`ask_for_others`]). Only a machine that the
/// user's own `safe.directory` names is looked up, because git compares the folder
/// with it.
///
/// What it does not see: a drive letter that stands for a share, a link inside a
/// local path that leads to one, what the configuration, the alternates or
/// `core.worktree` of a submodule name, and a `.git` that is swapped after this
/// looked at it.
///
/// # Errors
///
/// [`ShipErrorKind::Unknown`] without an output, with the folder's name; what a
/// listing failed with; or [`ShipErrorKind::Timeout`].
pub(crate) fn stays_on_this_machine(worktree: &Path) -> Result<(), ShipError> {
    if !cfg!(windows) {
        // No path names a machine here.
        return Ok(());
    }
    let root = match worktree.canonicalize() {
        // Git says so then, and goes nowhere.
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        root => root.map_err(AppError::from)?,
    };
    let until = Instant::now() + SCAN_TIMEOUT;
    let mut known = Known::of(root.clone(), until);
    let (submodules, unknown) = folders_with_a_repository(worktree, &root, until)?;
    unknown
        .iter()
        .chain(&submodules)
        .try_for_each(|folder| stays_here(&root, folder, &mut known))
}

/// The refusal of [`stays_on_this_machine`] for one folder.
fn stays_here(root: &Path, folder: &[u8], known: &mut Known) -> Result<(), ShipError> {
    let Some(elsewhere) = leads_to(root, folder, known)? else {
        return Ok(());
    };
    Err(ShipError::new(
        ShipErrorKind::Unknown,
        format!(
            "The Repository In `{}` Leads Git To Another Machine, `{elsewhere}` — Move Its `.git` Out Of The Worktree, Then Refresh.",
            String::from_utf8_lossy(folder)
        ),
    ))
}

/// `error` as Ship says it when the time was over.
fn timed(error: io::Error) -> ShipError {
    match error.kind() {
        io::ErrorKind::TimedOut => late(),
        _ => AppError::from(error).into(),
    }
}

/// Paths of folders, as git has them.
type Folders = Vec<Vec<u8>>;

/// The submodules of the index, and the repositories that it does not know.
fn folders_with_a_repository(
    worktree: &Path,
    root: &Path,
    until: Instant,
) -> Result<(Folders, Folders), ShipError> {
    let common_dir = repo::locate(worktree)?.common_dir;
    let env = [("GIT_COMMON_DIR", common_dir.into_os_string())];
    let list = |args: &[&str]| -> Result<Folders, AppError> {
        let ran = cli::run_bounded(
            &reads(worktree, args),
            &Bounds {
                env: Env::Also(&env),
                stdin: None,
                max_stdout: MAX_LISTING,
                timeout: SCAN_TIMEOUT,
            },
        )?;
        if ran.cut || !ran.output.success() {
            return Err(AppError::Git(format!(
                "`git ls-files` failed: {}",
                ran.output.stderr.trim()
            )));
        }
        let records = ran.output.stdout.split(|&byte| byte == 0);
        Ok(records.map(<[u8]>::to_vec).collect())
    };
    let staged = list(&["ls-files", "--stage", "-z"])?;
    let submodules = staged.into_iter().filter_map(|record| {
        let (meta, path) = record.split_once(|&byte| byte == b'\t')?;
        meta.starts_with(b"160000 ").then(|| path.to_vec())
    });
    let unknown = if may_list_others() {
        let others = list(&ask_for_others(worktree).each_ref().map(String::as_str))?;
        let folders = others.iter().filter_map(|path| path.strip_suffix(b"/"));
        folders.map(<[u8]>::to_vec).collect()
    } else {
        repositories_below(root, until).map_err(timed)?
    };
    Ok((submodules.collect(), unknown))
}

/// Lists what git does not know in `worktree`, a repository as `folder/`, and trusts
/// `worktree` alone, whatever the user's `safe.directory` says. Git for Windows goes
/// to a share that a `.git` file names when that setting allows it, and `*`, which
/// many people have, allows every one. The folder is then no repository to git if
/// nobody answers there, so it is not even listed. An empty value takes back what
/// stood before it. The worktree gets no trust by this that it did not have: git
/// was asked about it before.
pub(super) fn ask_for_others(worktree: &Path) -> [String; 8] {
    let own = format!("safe.directory={}", worktree.display());
    [
        "-c",
        "safe.directory=",
        "-c",
        &own,
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
    ]
    .map(str::to_owned)
}

/// The folders below `root` that hold a `.git`, found without git, no link followed:
/// an older git goes where a `.git` file leads while it lists them. Ignored ones are
/// among them, though git does not look into those. A folder that cannot be listed
/// is passed over; git cannot list it either.
fn repositories_below(root: &Path, until: Instant) -> io::Result<Folders> {
    let mut found = Vec::new();
    let mut waiting = vec![Vec::new()];
    while let Some(folder) = waiting.pop() {
        in_time(until)?;
        let Ok(entries) = fs::read_dir(below(root, &folder)) else {
            continue;
        };
        for entry in entries.flatten() {
            in_time(until)?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.eq_ignore_ascii_case(".git") {
                if !folder.is_empty() {
                    found.push(folder.clone());
                }
            } else if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                let above = if folder.is_empty() { &b""[..] } else { b"/" };
                waiting.push([&folder, above, name.as_bytes()].concat());
            }
        }
    }
    Ok(found)
}

/// The other machine to which the `.git` in `folder` leads git, if it does. What
/// a link says is read, and never what stands on the other machine.
fn leads_to(root: &Path, folder: &[u8], known: &mut Known) -> Result<Option<String>, ShipError> {
    let own = machine(&root.to_string_lossy());
    let away = |path: &Path| machine(&path.to_string_lossy()).filter(|to| Some(to) != own.as_ref());
    let git = [folder, b"/.git"].concat();
    let folder = match known.way(&git).map_err(timed)? {
        Way::Open | Way::ShortName { link: None } => below(root, folder),
        // Git goes through a junction as through a directory.
        Way::BehindLink(at) | Way::ShortName { link: Some(at) } => {
            let link = below(root, at);
            let target = fs::read_link(&link).map_err(AppError::from)?;
            let there = link.with_file_name("").join(&target);
            if let Some(elsewhere) = away(&target).or_else(|| away(&there)) {
                return Ok(Some(elsewhere));
            }
            let rest = folder[at.len()..].trim_prefix(b"/");
            if rest.is_empty() {
                there
            } else {
                below(&there, rest)
            }
        }
        Way::NoName(_) => {
            return Err(ShipError::new(
                ShipErrorKind::Unknown,
                format!(
                    "The Repository In `{}` Has A Name That This System Does Not Have — Rename It, Then Refresh.",
                    String::from_utf8_lossy(folder),
                ),
            ));
        }
    };
    let mut git = folder.join(".git");
    for _ in 0..MAX_LINKS {
        let Ok(meta) = fs::symlink_metadata(&git) else {
            return Ok(None);
        };
        // As it is written, and from where git reads it.
        let target = if meta.is_symlink() {
            fs::read_link(&git).map_err(AppError::from)?
        } else if meta.is_dir() {
            // A shared directory of its own can lead away once more.
            return Ok(text_of(&git.join("commondir")).and_then(|shared| {
                let shared = PathBuf::from(shared.trim_end());
                away(&shared).or_else(|| away(&git.join(&shared)))
            }));
        } else {
            // Git takes no other text for a `.git` file, and goes nowhere then.
            let Some(target) = text_of(&git).and_then(|text| {
                let target = text.strip_prefix("gitdir: ")?;
                Some(PathBuf::from(target.trim_end_matches(['\r', '\n'])))
            }) else {
                return Ok(None);
            };
            target
        };
        git = git.with_file_name("").join(&target);
        if let Some(elsewhere) = away(&target).or_else(|| away(&git)) {
            return Ok(Some(elsewhere));
        }
    }
    Ok(None)
}

fn text_of(path: &Path) -> Option<String> {
    let (mut file, _) = open_regular(path).ok()?;
    let text = read_at_most(&mut file, MAX_GIT_FILE).ok()??;
    Some(String::from_utf8_lossy(&text).into_owned())
}

/// The machine that a path of Windows names, in lower case: `\\host\share`, with
/// either slash, also in its verbatim form. A drive letter names none, although
/// it can stand for a share. Any other device is its own name, because there are
/// many that lead to a share (`\\.\GLOBALROOT\Device\Mup\host\share`).
fn machine(path: &str) -> Option<String> {
    let path = path.replace('/', "\\").to_ascii_lowercase();
    let device = [r"\\.\", r"\\?\", r"\??\"]
        .iter()
        .find_map(|lead| path.strip_prefix(lead));
    let Some(device) = device else {
        let share = path.strip_prefix(r"\\")?;
        return share.split('\\').next().map(str::to_owned);
    };
    let (name, rest) = device.split_once('\\').unwrap_or((device, ""));
    match name.as_bytes() {
        b"unc" => rest.split('\\').next().map(str::to_owned),
        [b'a'..=b'z', b':'] if stays_below(rest) => None,
        _ if name.starts_with("volume{") && stays_below(rest) => Some(name.to_owned()),
        _ => Some(path),
    }
}

/// Whether no `..` of `path` goes above where it begins, which after the name of
/// a device takes the name away: `\\.\C:\..\UNC\host` is `\\.\UNC\host`.
fn stays_below(path: &str) -> bool {
    let mut depth = 0_usize;
    path.split('\\').all(|part| {
        match part {
            "" | "." => {}
            ".." if depth == 0 => return false,
            ".." => depth -= 1,
            _ => depth += 1,
        }
        true
    })
}

/// One changed path in a [`StatusSnapshot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct StatusEntry {
    /// The path, relative to the worktree root.
    pub path: String,
    /// A rename's or copy's source path.
    pub orig_path: Option<String>,
    /// Porcelain v2's `X` (index) column: `.` unchanged, `?` untracked.
    pub index: u8,
    /// Porcelain v2's `Y` (working tree) column.
    pub worktree: u8,
    /// An unmerged (conflicted) path.
    pub unmerged: bool,
    /// A submodule. It is changed when another commit is checked out in it than the
    /// index names; what is not committed there is not looked for.
    pub is_submodule: bool,
}

impl StatusEntry {
    fn is_untracked(&self) -> bool {
        self.index == b'?'
    }
}

/// Keeps git from comparing the files of a submodule, which it does by a `git
/// status` there. That one obeys the configuration of the submodule's own repository,
/// and an agent can put any repository into that folder, with a clean filter that is
/// a program. A commit takes no more of a submodule than the commit that is checked
/// out in it. The option overrules `ignore` in `.gitmodules`, which an agent can
/// write too, and `diff.ignoreSubmodules`: [`is_ignored_submodule`] asks for both.
pub(super) const NOT_INTO_SUBMODULES: &str = "--ignore-submodules=dirty";

/// Branch state and changed paths from one `git status --porcelain=v2
/// --branch -z --untracked-files=all` call — the one query that replaces
/// separate `symbolic-ref`, `rev-parse @{u}` and `rev-list --count`
/// spawns.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct StatusSnapshot {
    /// The commit checked out; `None` on a branch without one.
    pub oid: Option<String>,
    /// The checked-out branch; `None` on a detached `HEAD`.
    pub head: Option<String>,
    /// The upstream (`origin/<branch>`), when one is configured.
    pub upstream: Option<String>,
    /// `(ahead, behind)` of the upstream; `None` without an upstream or
    /// when the upstream ref no longer exists.
    pub ahead_behind: Option<(u32, u32)>,
    /// Every changed, untracked or unmerged path.
    pub entries: Vec<StatusEntry>,
    /// What git calls deleted from the disk and a sparse checkout leaves out: it is
    /// what the index has for it, and `entries` say nothing of its absence.
    pub left_out: HashSet<String>,
}

/// A snapshot's paths split the way `git status` shows them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Classified {
    /// Paths with an index change. A partially staged file is in both
    /// this and `unstaged`.
    pub staged: Vec<String>,
    /// Tracked paths with a working-tree change.
    pub unstaged: Vec<String>,
    /// Untracked files.
    pub untracked: Vec<String>,
}

impl StatusSnapshot {
    /// Reads `worktree`'s status.
    pub(super) fn read(worktree: &Path) -> Result<Self, AppError> {
        let output = git(
            worktree,
            &[
                "status",
                "--porcelain=v2",
                "--branch",
                "-z",
                "--untracked-files=all",
                NOT_INTO_SUBMODULES,
            ],
            SCAN_TIMEOUT,
        )?;
        if !output.success() {
            return Err(AppError::Git(format!(
                "git status failed: {}",
                output.stderr.trim()
            )));
        }
        let mut snapshot = Self::parse(&output.stdout);
        snapshot.take_back_ignored_submodules(worktree)?;
        snapshot.take_back_what_is_left_out(worktree)?;
        Ok(snapshot)
    }

    /// Takes the submodules back that somebody told git not to call changed.
    fn take_back_ignored_submodules(&mut self, worktree: &Path) -> Result<(), AppError> {
        let is_changed =
            |entry: &StatusEntry| entry.is_submodule && !entry.unmerged && entry.worktree != b'.';
        if !self.entries.iter().any(is_changed) {
            return Ok(());
        }
        let is_ignored = is_ignored_submodule(worktree)?;
        for entry in &mut self.entries {
            if is_changed(entry) && is_ignored(&entry.path) {
                entry.worktree = b'.';
            }
        }
        self.entries
            .retain(|entry| (entry.index, entry.worktree) != (b'.', b'.'));
        Ok(())
    }

    /// Takes the deletions back that a sparse checkout made: see [`sparse`].
    fn take_back_what_is_left_out(&mut self, worktree: &Path) -> Result<(), AppError> {
        let gone = self.entries.iter().filter_map(|entry| {
            let path = match entry.worktree {
                _ if entry.unmerged => None,
                b'D' => Some(&entry.path),
                b'R' => entry.orig_path.as_ref(),
                _ => None,
            };
            path.filter(|path| sparse::is_absent(&worktree.join(path)))
        });
        let gone: Vec<String> = gone.cloned().collect();
        let left_out = sparse::left_out(
            worktree,
            gone.iter().map(|path| path.as_bytes()),
            READ_TIMEOUT,
        )?;
        let is_left_out = |path: &str| left_out.contains(path.as_bytes());
        for entry in &mut self.entries {
            match entry.worktree {
                _ if entry.unmerged => {}
                b'D' if is_left_out(&entry.path) => entry.worktree = b'.',
                // The file at its new path is new then.
                b'R' if entry.orig_path.as_deref().is_some_and(is_left_out) => {
                    entry.worktree = b'A';
                    entry.orig_path = None;
                }
                _ => {}
            }
        }
        self.entries
            .retain(|entry| (entry.index, entry.worktree) != (b'.', b'.'));
        self.left_out = gone
            .iter()
            .filter(|path| is_left_out(path))
            .cloned()
            .collect();
        Ok(())
    }

    /// Parses `--porcelain=v2 --branch -z` output. Unknown record kinds
    /// (including `!` ignored entries) are skipped.
    pub(super) fn parse(raw: &[u8]) -> Self {
        let mut snapshot = Self::default();
        let mut records = raw.split(|&byte| byte == 0).filter(|r| !r.is_empty());
        while let Some(record) = records.next() {
            match record.first() {
                Some(b'#') => snapshot.parse_header(&String::from_utf8_lossy(record)),
                // `1 XY sub mH mI mW hH hI <path>`
                Some(b'1') => snapshot.push_changed(record, 9, None),
                // `2 XY sub mH mI mW hH hI Xscore <path>`, then the
                // source path as its own NUL-terminated record.
                Some(b'2') => {
                    let orig = records.next().map(decode);
                    snapshot.push_changed(record, 10, orig);
                }
                // `u XY sub m1 m2 m3 mW h1 h2 h3 <path>`
                Some(b'u') => snapshot.push_changed(record, 11, None),
                // `? <path>`
                Some(b'?') => snapshot.entries.push(StatusEntry {
                    path: decode(record.get(2..).unwrap_or_default()),
                    orig_path: None,
                    index: b'?',
                    worktree: b'?',
                    unmerged: false,
                    is_submodule: false,
                }),
                _ => {}
            }
        }
        snapshot
    }

    fn parse_header(&mut self, header: &str) {
        if let Some(oid) = header.strip_prefix("# branch.oid ") {
            self.oid = (oid != "(initial)").then(|| oid.to_owned());
        } else if let Some(head) = header.strip_prefix("# branch.head ") {
            self.head = (head != "(detached)").then(|| head.to_owned());
        } else if let Some(upstream) = header.strip_prefix("# branch.upstream ") {
            self.upstream = Some(upstream.to_owned());
        } else if let Some(counts) = header.strip_prefix("# branch.ab ") {
            let mut parts = counts.split(' ');
            let ahead = parts.next().and_then(|a| a.strip_prefix('+')?.parse().ok());
            let behind = parts.next().and_then(|b| b.strip_prefix('-')?.parse().ok());
            self.ahead_behind = ahead.zip(behind);
        }
    }

    /// Pushes a `1`/`2`/`u` record: `fields` space-separated fields, the
    /// last being the path (which may itself contain spaces).
    fn push_changed(&mut self, record: &[u8], fields: usize, orig_path: Option<String>) {
        let mut parts = record.splitn(fields, |&byte| byte == b' ');
        let kind = parts.next();
        let Some(&[index, worktree]) = parts.next() else {
            return;
        };
        // `N...`, or for a submodule `S` and what changed of it.
        let (Some(submodule), Some(path)) = (parts.next(), parts.nth(fields - 4)) else {
            return;
        };
        self.entries.push(StatusEntry {
            path: decode(path),
            orig_path,
            index,
            worktree,
            unmerged: kind == Some(b"u"),
            is_submodule: submodule.starts_with(b"S"),
        });
    }

    /// The snapshot's paths as staged/unstaged/untracked lists.
    pub(super) fn classify(&self) -> Classified {
        let mut classified = Classified::default();
        for entry in &self.entries {
            if entry.is_untracked() {
                classified.untracked.push(entry.path.clone());
                continue;
            }
            if entry.index != b'.' {
                classified.staged.push(entry.path.clone());
            }
            if entry.worktree != b'.' {
                classified.unstaged.push(entry.path.clone());
            }
        }
        classified
    }

    /// The source paths of working-tree renames whose destination is in
    /// `paths`: `mv b c` followed by `git add -N c` is one entry for `c`,
    /// and the deletion of `b` appears nowhere else in the snapshot. A
    /// staged rename's source is already deleted in the index.
    pub(super) fn worktree_rename_sources_of<'a>(
        &'a self,
        paths: &HashSet<&str>,
    ) -> impl Iterator<Item = &'a str> {
        self.entries
            .iter()
            .filter(|entry| entry.worktree == b'R' && paths.contains(entry.path.as_str()))
            .filter_map(|entry| entry.orig_path.as_deref())
    }

    /// Paths whose deletion is staged, whether or not a copy is still on
    /// disk (`git rm --cached`).
    pub(super) fn staged_deletions(&self) -> HashSet<&str> {
        self.entries
            .iter()
            .filter(|entry| !entry.unmerged && entry.index == b'D')
            .map(|entry| entry.path.as_str())
            .collect()
    }

    /// Paths that staging everything would delete: gone from the index or
    /// from the working tree. A path with an untracked copy on disk is
    /// left out, because `git add` would bring it back.
    pub(super) fn all_deletions(&self) -> HashSet<&str> {
        let untracked: HashSet<&str> = self
            .entries
            .iter()
            .filter(|entry| entry.is_untracked())
            .map(|entry| entry.path.as_str())
            .collect();
        self.entries
            .iter()
            .filter(|entry| !entry.unmerged && (entry.index == b'D' || entry.worktree == b'D'))
            .map(|entry| entry.path.as_str())
            .filter(|path| !untracked.contains(path))
            .collect()
    }

    /// Paths with unresolved merge conflicts.
    pub(super) fn unmerged(&self) -> impl Iterator<Item = &str> {
        self.entries
            .iter()
            .filter(|entry| entry.unmerged)
            .map(|entry| entry.path.as_str())
    }

    /// The source paths of renames whose destination is in
    /// `paths` — a rename is a deletion plus an addition, and both
    /// halves belong to the same change.
    pub(super) fn rename_sources_of<'a>(
        &'a self,
        paths: &HashSet<&str>,
    ) -> impl Iterator<Item = &'a str> {
        self.entries.iter().filter_map(|entry| {
            let orig = entry.orig_path.as_deref()?;
            paths.contains(entry.path.as_str()).then_some(orig)
        })
    }
}

/// Whether git is told to leave the submodule at a path out of what is changed. The
/// configuration says it for one (`submodule.<name>.ignore`) before `.gitmodules`
/// does, and `diff.ignoreSubmodules` says it for those of which neither says a thing.
fn is_ignored_submodule(worktree: &Path) -> Result<impl Fn(&str) -> bool, AppError> {
    let told = |args: &[&str], stdin: &[u8]| -> Result<Vec<(String, String)>, AppError> {
        let ask = [&["config"], args, &["-z", "--get-regexp"]].concat();
        let keys = r"^(submodule\..*\.(path|ignore)|diff\.ignoresubmodules)$";
        let ask = [&ask[..], &[keys]].concat();
        let output = cli::run_with_stdin(&reads(worktree, &ask), stdin, READ_TIMEOUT)?;
        let records = output.stdout.split(|&byte| byte == 0);
        let said = records.filter_map(|record| {
            let said = decode(record);
            let (key, value) = said.split_once('\n')?;
            Some((key.to_owned(), value.to_owned()))
        });
        Ok(said.collect())
    };
    let modules = open_regular(&worktree.join(".gitmodules"))
        .and_then(|(mut file, _)| read_at_most(&mut file, MAX_GIT_FILE));
    let modules = modules.ok().flatten().unwrap_or_default();
    let modules = told(&["--file", "-"], &modules)?;
    let config = told(&[], b"")?;
    let last = |said: &[(String, String)], key: &str| {
        let mut said = said.iter().rev();
        said.find_map(|(said, how)| (said == key).then(|| how == "all"))
    };
    let of_all = last(&config, "diff.ignoresubmodules").unwrap_or(false);
    let of_one: HashMap<String, bool> = modules
        .iter()
        .filter_map(|(key, path)| {
            let key = format!("{}.ignore", key.strip_suffix(".path")?);
            let how = last(&config, &key).or_else(|| last(&modules, &key))?;
            Some((path.clone(), how))
        })
        .collect();
    Ok(move |path: &str| of_one.get(path).copied().unwrap_or(of_all))
}

fn decode(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

// ── Diff stat ─────────────────────────────────────────────────────────

/// Files/insertions/deletions of a change, counted the way `git diff
/// --numstat --no-renames` counts them: a rename is a deletion plus an
/// addition, and a binary file counts as changed with no lines.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffStat {
    /// Files changed.
    pub files_changed: u32,
    /// Lines added.
    pub insertions: u32,
    /// Lines removed.
    pub deletions: u32,
}

impl DiffStat {
    fn add(&mut self, insertions: u32, deletions: u32) {
        self.files_changed = self.files_changed.saturating_add(1);
        self.insertions = self.insertions.saturating_add(insertions);
        self.deletions = self.deletions.saturating_add(deletions);
    }
}

impl AddAssign for DiffStat {
    fn add_assign(&mut self, other: Self) {
        self.files_changed = self.files_changed.saturating_add(other.files_changed);
        self.insertions = self.insertions.saturating_add(other.insertions);
        self.deletions = self.deletions.saturating_add(other.deletions);
    }
}

/// Options every numstat query shares: NUL-separated verbatim paths,
/// renames split into delete + add (so a preview and the final commit
/// count the same way), no user textconv or external diff programs, and no
/// look into a submodule.
pub(super) const NUMSTAT_ARGS: [&str; 5] = [
    "--numstat",
    "-z",
    "--no-renames",
    "--no-textconv",
    NOT_INTO_SUBMODULES,
];

/// Runs a numstat-producing git command (`args` must include
/// [`NUMSTAT_ARGS`]) in `worktree`, counting only the paths `keep`
/// accepts.
pub(super) fn numstat(
    worktree: &Path,
    args: &[&str],
    keep: impl Fn(&str) -> bool,
) -> Result<DiffStat, AppError> {
    let output = git(worktree, args, SCAN_TIMEOUT)?;
    if !output.success() {
        return Err(AppError::Git(format!(
            "git {} --numstat failed: {}",
            args.first().copied().unwrap_or_default(),
            output.stderr.trim()
        )));
    }
    let mut stat = DiffStat::default();
    accumulate_numstat(&output.stdout, keep, &mut stat);
    Ok(stat)
}

/// Adds each `insertions\tdeletions\tpath` record of `-z --no-renames`
/// numstat output to `stat`. A binary file reports `-\t-` and counts as
/// changed with no lines.
fn accumulate_numstat(raw: &[u8], keep: impl Fn(&str) -> bool, stat: &mut DiffStat) {
    for record in raw.split(|&byte| byte == 0) {
        let text = String::from_utf8_lossy(record);
        let mut fields = text.splitn(3, '\t');
        let (Some(insertions), Some(deletions), Some(path)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if keep(path) {
            stat.add(
                insertions.trim().parse().unwrap_or(0),
                deletions.trim().parse().unwrap_or(0),
            );
        }
    }
}

/// How many bytes git inspects for a NUL when deciding a file is binary.
const BINARY_SNIFF_BYTES: usize = 8000;

/// Adds an untracked file at `worktree/rel` to `stat` the way `git`
/// will count it once added: lines are `\n`-terminated (a final line
/// without one still counts), a file with a NUL in its first 8000 bytes
/// is binary (no lines), and a symlink is one line (its target). A path
/// that cannot be read is left out.
pub(super) fn add_untracked(stat: &mut DiffStat, worktree: &Path, rel: &str) {
    let full = worktree.join(rel);
    let Ok(meta) = fs::symlink_metadata(&full) else {
        return;
    };
    if meta.is_symlink() {
        stat.add(1, 0);
        return;
    }
    let Ok(contents) = fs::read(&full) else {
        return;
    };
    let sniff = &contents[..contents.len().min(BINARY_SNIFF_BYTES)];
    if sniff.contains(&0) {
        stat.add(0, 0);
        return;
    }
    stat.add(line_count(&contents), 0);
}

/// Lines in `contents` as git counts them.
fn line_count(contents: &[u8]) -> u32 {
    let newlines = contents.iter().filter(|&&byte| byte == b'\n').count();
    let unterminated = contents.last().is_some_and(|&byte| byte != b'\n');
    u32::try_from(newlines + usize::from(unterminated)).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::TempRepo;

    #[test]
    fn test_repositories_below_finds_each_folder_with_a_git_of_its_own() {
        let repo = TempRepo::new("repositories-below");
        repo.write("new/.git", "gitdir: elsewhere\n");
        repo.write("a/b/.git/HEAD", "ref: refs/heads/main\n");
        repo.write("a/plain.txt", "x\n");
        let root = repo.root().canonicalize().unwrap();
        let until = Instant::now() + SCAN_TIMEOUT;
        let mut found = repositories_below(&root, until).unwrap();
        found.sort();
        assert_eq!(found, [&b"a/b"[..], b"new"]);
        let nothing = repositories_below(&root.join("not/there"), until);
        assert_eq!(nothing.unwrap().len(), 0);
    }

    #[test]
    fn test_machine_reads_every_way_to_name_a_share() {
        for path in [
            r"\\Host\share\x",
            "//host/share",
            r"\\?\UNC\host\share",
            r"\\.\unc\HOST\share",
            "//?/unc/host/x",
            "//host",
            r"\??\UNC\host\share",
            "/??/unc/host",
        ] {
            assert_eq!(machine(path).as_deref(), Some("host"), "{path}");
        }
        for path in [
            r"C:\a",
            r"\\?\C:\a",
            "../.git/modules/x",
            "/host/share",
            r"\\?\C:\a\..\b",
            "",
        ] {
            assert_eq!(machine(path), None, "{path}");
        }
        // The names of devices that lead to a share are many.
        for path in [
            r"\\.\globalroot\device\mup\host\share",
            r"\\.\global\unc\host\share",
            r"\\.\pipe",
            r"\\.\c:\a\..\..\unc\host\share",
            r"\??\c",
        ] {
            assert_eq!(machine(path).as_deref(), Some(path), "{path}");
        }
        assert_eq!(
            machine(r"\\?\Volume{1}\a"),
            machine(r"\\.\volume{1}/b"),
            "a volume without a letter is one place"
        );
    }

    fn records(parts: &[&[u8]]) -> Vec<u8> {
        let mut raw = Vec::new();
        for part in parts {
            raw.extend_from_slice(part);
            raw.push(0);
        }
        raw
    }

    #[test]
    fn test_parse_headers() {
        let raw = records(&[
            b"# branch.oid 48fa963fc393d799a6c15c74e2937ca98a2f9621",
            b"# branch.head swarm/x-abcd1234",
            b"# branch.upstream origin/swarm/x-abcd1234",
            b"# branch.ab +3 -1",
        ]);
        let snapshot = StatusSnapshot::parse(&raw);
        assert_eq!(snapshot.head.as_deref(), Some("swarm/x-abcd1234"));
        assert_eq!(
            snapshot.upstream.as_deref(),
            Some("origin/swarm/x-abcd1234")
        );
        assert_eq!(snapshot.ahead_behind, Some((3, 1)));
        assert_eq!(snapshot.entries, []);
    }

    #[test]
    fn test_parse_detached_head_without_upstream() {
        let raw = records(&[b"# branch.oid abc", b"# branch.head (detached)"]);
        let snapshot = StatusSnapshot::parse(&raw);
        assert_eq!(snapshot.head, None);
        assert_eq!(snapshot.upstream, None);
        assert_eq!(snapshot.ahead_behind, None);
    }

    /// Paths come through verbatim: spaces, non-ASCII, brackets, and a
    /// rename whose names contain ` -> `.
    #[test]
    fn test_parse_entries_keeps_paths_verbatim() {
        let hash = "45b983be36b73c0788dc9cbcb76cbb80fc7bb057";
        let modified = format!("1 .M N... 100644 100644 100644 {hash} {hash} a b.txt");
        let staged = format!("1 A. N... 000000 100644 100644 {hash} {hash} caf\u{e9}.txt");
        let renamed = format!("2 R. N... 100644 100644 100644 {hash} {hash} R100 new -> x.txt");
        let conflict =
            format!("u UU N... 100644 100644 100644 100644 {hash} {hash} {hash} both.txt");
        let raw = records(&[
            modified.as_bytes(),
            staged.as_bytes(),
            renamed.as_bytes(),
            b"old -> y.txt",
            conflict.as_bytes(),
            b"? app/[slug]/page.tsx",
            b"! ignored.log",
        ]);
        let snapshot = StatusSnapshot::parse(&raw);
        let paths: Vec<&str> = snapshot.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "a b.txt",
                "caf\u{e9}.txt",
                "new -> x.txt",
                "both.txt",
                "app/[slug]/page.tsx"
            ]
        );
        assert_eq!(
            snapshot.entries[2].orig_path.as_deref(),
            Some("old -> y.txt")
        );
        assert!(snapshot.entries[3].unmerged);
        assert_eq!(snapshot.unmerged().collect::<Vec<_>>(), ["both.txt"]);

        let classified = snapshot.classify();
        assert_eq!(
            classified.staged,
            ["caf\u{e9}.txt", "new -> x.txt", "both.txt"]
        );
        assert_eq!(classified.unstaged, ["a b.txt", "both.txt"]);
        assert_eq!(classified.untracked, ["app/[slug]/page.tsx"]);

        let wanted = HashSet::from(["new -> x.txt"]);
        assert_eq!(
            snapshot.rename_sources_of(&wanted).collect::<Vec<_>>(),
            ["old -> y.txt"]
        );
    }

    #[test]
    fn test_accumulate_numstat_counts_kept_paths_and_binaries() {
        let raw = records(&[b"3\t1\tsrc/a.rs", b"-\t-\tlogo.png", b"10\t0\tskipped.env"]);
        let mut stat = DiffStat::default();
        accumulate_numstat(&raw, |path| path != "skipped.env", &mut stat);
        assert_eq!(
            stat,
            DiffStat {
                files_changed: 2,
                insertions: 3,
                deletions: 1
            }
        );
    }

    #[test]
    fn test_accumulate_numstat_skips_empty_records() {
        let raw = records(&[b"", b"1\t2\ta.txt", b""]);
        let mut stat = DiffStat::default();
        accumulate_numstat(&raw, |_| true, &mut stat);
        assert_eq!(stat.files_changed, 1);
        assert_eq!((stat.insertions, stat.deletions), (1, 2));
    }

    /// git counts `"a\nb\n"` as two lines, not three, and a final line
    /// without a newline still counts.
    #[test]
    fn test_line_count_matches_git() {
        assert_eq!(line_count(b""), 0);
        assert_eq!(line_count(b"a\nb\n"), 2);
        assert_eq!(line_count(b"a\nb"), 2);
        assert_eq!(line_count(b"\n"), 1);
    }

    /// The preview's untracked estimate agrees with what git reports
    /// once the same files are committed.
    #[test]
    fn test_untracked_estimate_matches_git_numstat() {
        let repo = TempRepo::new("numstat-untracked");
        repo.write("two-lines.txt", "a\nb\n");
        repo.write("no-final-newline.txt", "a\nb");
        std::fs::write(repo.root().join("blob.bin"), b"\0\x01\x02").unwrap();

        let mut estimate = DiffStat::default();
        for path in ["two-lines.txt", "no-final-newline.txt", "blob.bin"] {
            add_untracked(&mut estimate, repo.root(), path);
        }

        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-m", "files"]);
        let mut args = vec!["show", "--format="];
        args.extend(NUMSTAT_ARGS);
        args.push("HEAD");
        let actual = numstat(repo.root(), &args, |_| true).unwrap();

        assert_eq!(estimate, actual);
        assert_eq!(
            actual,
            DiffStat {
                files_changed: 3,
                insertions: 4,
                deletions: 0
            }
        );
    }

    /// A real repository, end to end: every shape of path survives the
    /// snapshot, and the branch headers match reality.
    #[test]
    fn test_read_against_real_git() {
        let repo = TempRepo::new("status-v2");
        repo.write("a b.txt", "x");
        repo.write("caf\u{e9}.txt", "x");
        repo.write("app/[slug]/page.tsx", "x");
        repo.write("old.txt", "x\n");
        repo.git(&["add", "old.txt"]);
        repo.git(&["commit", "-m", "old"]);
        repo.git(&["mv", "old.txt", "new.txt"]);

        let snapshot = StatusSnapshot::read(repo.root()).unwrap();
        assert_eq!(snapshot.head.as_deref(), Some("main"));
        assert_eq!(snapshot.upstream, None);
        let classified = snapshot.classify();
        assert_eq!(classified.staged, ["new.txt"]);
        let mut untracked = classified.untracked;
        untracked.sort();
        assert_eq!(
            untracked,
            ["a b.txt", "app/[slug]/page.tsx", "caf\u{e9}.txt"]
        );
        assert_eq!(snapshot.entries[0].orig_path.as_deref(), Some("old.txt"));
    }
}
