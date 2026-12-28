//! The seal: one line of text for what a commit would hold. A page asks for
//! it, reads the changes after it, and gives it back with the button; the
//! commit is refused once it no longer holds. It is a comparison and never an
//! input: nothing is read out of it.
//!
//! It is `<head>.<all|staged>.<index>.<disk>`. *index* covers the name of the
//! branch, every path whose removal is staged, and of the files that would be
//! committed what the index has for them and their attributes, which say what git
//! makes of a file. *disk* covers those files as they stand in the worktree, in
//! both modes, because that is what a page shows of them. Their raw bytes: the
//! question is whether something changed. A page shows nothing of a file that a
//! filter keeps in another form, so what such a filter does is not sealed.
//!
//! A commit takes the index, and that it has the text of the disk is only what
//! `git status` believes. [`unlike_what_was_shown`] looks. A file that is rightly
//! not on the disk, because the index marks it "skip worktree" or a sparse checkout
//! leaves it out, is shown as the index has it, and that entry is what counts.
//!
//! [`unpushed`] is the other half: the commits that a push would send, also those
//! that the agent made.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::Instant;

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::commit::StagingMode;
use super::deny::{self, SkippedFile};
use super::push::is_object_id;
use super::status::StatusSnapshot;
use super::{ShipError, ShipErrorKind, git, reads};
use crate::error::AppError;
use crate::git::cli::{GitOutput, SCAN_TIMEOUT, run_with_env, run_with_stdin};
use crate::git::index_file::hexadecimal;
use crate::git::inside::{Blocked, Found, Known};
use crate::git::repo;
use crate::git::sealed::{PrivateDir, no_fetch};
use crate::git::sparse;

/// See the module doc.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Seal {
    head: String,
    /// The branch checked out; *index* covers it too.
    branch: Option<String>,
    mode: StagingMode,
    index: String,
    disk: Disk,
    /// Of the sealed files that are rightly not on the disk, what the index has:
    /// `<mode> <object>`.
    from_index: BTreeMap<String, String>,
    /// A file that is rightly not on the disk and that a sealed one would push out
    /// of the index, because it stands where a folder above it would be.
    displaced: Option<String>,
}

/// What stands in the worktree at the sealed paths.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Disk {
    digest: String,
    /// The paths that nobody could look at.
    unread: Vec<String>,
    /// The paths at which nothing stands.
    gone: Vec<String>,
}

impl fmt::Display for Seal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mode = match self.mode {
            StagingMode::All => "all",
            StagingMode::Staged => "staged",
        };
        write!(
            f,
            "{}.{mode}.{}.{}",
            self.head, self.index, self.disk.digest
        )
    }
}

/// The paths a commit of `survivors` touches: they and what they were renamed from.
pub(super) fn sealed_paths<'a>(
    snapshot: &'a StatusSnapshot,
    survivors: &'a [String],
) -> BTreeSet<&'a str> {
    let own: HashSet<&str> = survivors.iter().map(String::as_str).collect();
    let sources = snapshot
        .entries
        .iter()
        .filter(|entry| own.contains(entry.path.as_str()))
        .filter_map(|entry| entry.orig_path.as_deref());
    own.iter().copied().chain(sources).collect()
}

/// The paths whose removal is staged. The deny list keeps a file out and lets
/// its removal through, so a commit holds these whatever their names.
pub(super) fn gone(snapshot: &StatusSnapshot) -> BTreeSet<&str> {
    snapshot
        .entries
        .iter()
        .filter(|entry| !entry.unmerged)
        .filter_map(|entry| match entry.index {
            b'D' => Some(entry.path.as_str()),
            b'R' => entry.orig_path.as_deref(),
            _ => None,
        })
        .collect()
}

/// Whether `after`, read when everything was staged, holds something that was
/// not sealed: a change in the index that neither `paths` nor `gone` names, or
/// in "all" mode a path of `paths` that still differs on disk. A submodule
/// with changes of its own differs for ever, and `git add` leaves them as they
/// are; one whose checked out commit is not the staged one does not pass.
pub(super) fn strange(
    after: &StatusSnapshot,
    paths: &BTreeSet<&str>,
    gone: &BTreeSet<&str>,
    mode: StagingMode,
) -> bool {
    let sealed = |path: &str| paths.contains(path) || gone.contains(path);
    after.entries.iter().any(|entry| {
        let path = entry.path.as_str();
        let staged = !matches!(entry.index, b'.' | b'?');
        let source = match entry.index {
            b'R' => entry.orig_path.as_deref(),
            _ => None,
        };
        let stale = mode == StagingMode::All
            && entry.worktree != b'.'
            && paths.contains(path)
            && !entry.is_only_dirty_inside;
        stale || (staged && !(sealed(path) && source.is_none_or(sealed)))
    })
}

impl Seal {
    /// The seal of what `mode` would commit of `snapshot`, `paths` being the
    /// [`sealed_paths`] of what the deny list lets through.
    ///
    /// # Errors
    ///
    /// What `git ls-files` failed with, and [`ShipErrorKind::Timeout`] when the
    /// files could not be read in time.
    pub(super) fn take(
        worktree: &Path,
        snapshot: &StatusSnapshot,
        mode: StagingMode,
        paths: &BTreeSet<&str>,
    ) -> Result<Self, ShipError> {
        let disk = disk_part(worktree, paths)?;
        let index = index_part(worktree, snapshot, paths, &disk.gone)?;
        Ok(Self {
            head: snapshot.oid.clone().unwrap_or_default(),
            branch: snapshot.head.clone(),
            mode,
            index: index.digest,
            disk,
            from_index: index.from_index,
            displaced: index.displaced,
        })
    }

    /// The commit it was taken on.
    pub(super) fn head(&self) -> &str {
        &self.head
    }

    /// The sealed paths that nobody could look at: a file that may not be read,
    /// or one that only a link leads to. The seal cannot tell a change of theirs.
    pub(super) fn unread(&self) -> impl Iterator<Item = &str> {
        self.disk.unread.iter().map(String::as_str)
    }

    /// See the field.
    pub(super) fn displaced(&self) -> Option<&str> {
        self.displaced.as_deref()
    }

    /// Whether the head, the branch and the files on disk are still the sealed
    /// ones once everything is staged; in "staged" mode the index too, which "all"
    /// mode has changed itself (see [`strange`]).
    pub(super) fn still_holds(
        &self,
        worktree: &Path,
        now: &StatusSnapshot,
        paths: &BTreeSet<&str>,
    ) -> Result<bool, ShipError> {
        let disk = disk_part(worktree, paths)?;
        Ok(now.oid.as_deref().unwrap_or_default() == self.head
            && now.head == self.branch
            && disk == self.disk
            && (self.mode == StagingMode::All
                || index_part(worktree, now, paths, &disk.gone)?.digest == self.index))
    }
}

/// A NUL ends every field, and no path holds one.
fn field(hash: &mut Sha256, bytes: &[u8]) {
    hash.update(bytes);
    hash.update([0]);
}

/// The settings for an index of our own. The first would mark every entry as
/// unchanged, the second leave a part of it in the repository, the third have a
/// program say what changed.
const OWN_INDEX: [&str; 6] = [
    "-c",
    "core.ignoreStat=false",
    "-c",
    "core.splitIndex=false",
    "-c",
    "core.fsmonitor=false",
];

/// What `tree` has otherwise than it was shown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Unlike {
    /// The index has another entry now for a file that it alone has.
    Index,
    /// This file differs from the disk, or is not there.
    Disk(String),
}

/// The first of `paths` that `tree` has otherwise than it was shown: with another
/// content, mode or kind than the disk, or, when `seal` took it from the index,
/// than that entry. An index says of a file that it did not change when it has a mark,
/// "assume unchanged" or "skip worktree", or the size and the time that the index
/// remembers. So git compares the disk with an index that is made of `tree` and
/// remembers nothing. It converts each file as `git add` does.
///
/// # Errors
///
/// What git failed with.
pub(super) fn unlike_what_was_shown(
    worktree: &Path,
    seal: &Seal,
    tree: &str,
    paths: &BTreeSet<&str>,
) -> Result<Option<Unlike>, AppError> {
    let listed = git(
        worktree,
        &["ls-tree", "-r", "-z", "--full-tree", tree],
        SCAN_TIMEOUT,
    )?;
    if !listed.success() {
        return Err(failed("ls-tree", &listed));
    }
    let is_sealed = |path: &[u8]| paths.contains(String::from_utf8_lossy(path).as_ref());
    let mut entries = Vec::new();
    let mut from_index = 0;
    for record in listed.stdout.split_inclusive(|&byte| byte == 0) {
        // `<mode> <type> <object>\t<path>`. Git looks for the attributes that are
        // gone from the disk in the index.
        let (meta, path) = record.split_once(|&byte| byte == b'\t').unwrap_or_default();
        let path = path.trim_suffix(b"\0");
        if let Some(entry) = seal.from_index.get(String::from_utf8_lossy(path).as_ref()) {
            let meta = String::from_utf8_lossy(meta);
            let mut meta = meta.split(' ');
            let has = meta.next().zip(meta.nth(1));
            if has != entry.split_once(' ') {
                return Ok(Some(Unlike::Index));
            }
            from_index += 1;
        }
        if is_sealed(path) || path == b".gitattributes" || path.ends_with(b"/.gitattributes") {
            entries.extend_from_slice(record);
        }
    }
    if from_index != seal.from_index.len() {
        return Ok(Some(Unlike::Index));
    }

    let private = PrivateDir::create(&std::path::absolute(std::env::temp_dir())?)?;
    let env = [("GIT_INDEX_FILE", private.path().join("index").into())];
    // No hook hears of this index: there is nothing at this path.
    let hooks = format!("core.hooksPath={}", private.path().join("hooks").display());
    let ask = |args: &[&str], stdin: Option<&[u8]>| {
        let args = [&OWN_INDEX[..], &["-c", &hooks], args].concat();
        run_with_env(&reads(worktree, &args), &env, stdin, SCAN_TIMEOUT)
    };
    let made = ask(&["update-index", "-z", "--index-info"], Some(&entries))?;
    if !made.success() {
        return Err(failed("update-index", &made));
    }
    let compared = ask(
        &[
            "-c",
            // Drops the files that git had to open to find them equal.
            "diff.autoRefreshIndex=true",
            "diff",
            "--name-only",
            "-z",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            // What is not committed in a submodule stays there.
            "--ignore-submodules=dirty",
        ],
        None,
    )?;
    if !compared.success() {
        return Err(failed("diff", &compared));
    }
    let mut differing = compared.stdout.split(|&byte| byte == 0);
    let is_from_disk = |path: &[u8]| {
        let path = String::from_utf8_lossy(path);
        paths.contains(path.as_ref()) && !seal.from_index.contains_key(path.as_ref())
    };
    let first = differing.find(|path| !path.is_empty() && is_from_disk(path));
    Ok(first.map(|path| Unlike::Disk(String::from_utf8_lossy(path).into_owned())))
}

/// The mark that keeps git from looking at `path` on the disk, if its entry in the
/// index has one, as `git update-index` spells it.
pub(super) fn mark(worktree: &Path, path: &str) -> Result<Option<&'static str>, AppError> {
    let listed = git(
        worktree,
        &[
            "ls-files",
            "-v",
            "-z",
            "--",
            &format!(":(top,literal){path}"),
        ],
        SCAN_TIMEOUT,
    )?;
    if !listed.success() {
        return Err(failed("ls-files", &listed));
    }
    Ok(match listed.stdout.first() {
        Some(tag) if tag.eq_ignore_ascii_case(&SKIPPED) => Some("skip-worktree"),
        Some(tag) if tag.is_ascii_lowercase() => Some("assume-unchanged"),
        _ => None,
    })
}

fn failed(command: &str, output: &GitOutput) -> AppError {
    AppError::Git(format!("git {command} failed: {}", output.stderr.trim()))
}

/// How `git ls-files -v` tags an entry that is marked "skip worktree"; in lower
/// case when it is marked "assume unchanged" too.
const SKIPPED: u8 = b'S';

/// What the index says of the sealed files.
struct IndexPart {
    digest: String,
    /// As [`Seal::from_index`].
    from_index: BTreeMap<String, String>,
    /// As [`Seal::displaced`].
    displaced: Option<String>,
}

/// `gone_from_disk`: those of `paths` that are not on the disk.
fn index_part(
    worktree: &Path,
    snapshot: &StatusSnapshot,
    paths: &BTreeSet<&str>,
    gone_from_disk: &[String],
) -> Result<IndexPart, AppError> {
    let mut hash = Sha256::new();
    field(
        &mut hash,
        snapshot.head.as_deref().unwrap_or_default().as_bytes(),
    );
    for path in gone(snapshot) {
        field(&mut hash, path.as_bytes());
    }
    // No path is empty, so this ends the list.
    field(&mut hash, b"");
    let listed = git(worktree, &["ls-files", "-v", "--stage", "-z"], SCAN_TIMEOUT)?;
    if !listed.success() {
        return Err(failed("ls-files", &listed));
    }
    let gone_from_disk: HashSet<&str> = gone_from_disk.iter().map(String::as_str).collect();
    let mut from_index = BTreeMap::new();
    let mut displaced = None;
    for record in listed.stdout.split(|&byte| byte == 0) {
        // `<tag> <mode> <object> <stage>\t<path>`
        let Some((meta, path)) = record.split_once(|&byte| byte == b'\t') else {
            continue;
        };
        let path = String::from_utf8_lossy(path);
        let is_left_out = meta
            .first()
            .is_some_and(|tag| tag.eq_ignore_ascii_case(&SKIPPED))
            || snapshot.left_out.contains(path.as_ref());
        if is_left_out
            && displaced.is_none()
            && path
                .match_indices('/')
                .any(|(at, _)| stands_there(worktree, paths, &path[..at]))
        {
            displaced = Some(path.clone().into_owned());
        }
        if !paths.contains(path.as_ref()) {
            continue;
        }
        field(&mut hash, record);
        if is_left_out && gone_from_disk.contains(path.as_ref()) {
            let meta = String::from_utf8_lossy(meta);
            let entry = meta
                .split_once(' ')
                .and_then(|(_, entry)| entry.rsplit_once(' '));
            from_index.insert(
                path.into_owned(),
                entry.map_or_default(|(entry, _)| entry.to_owned()),
            );
        }
    }
    // Also what has no mark: a sparse checkout can leave it out no longer.
    field(&mut hash, b"");
    for path in from_index.keys() {
        field(&mut hash, path.as_bytes());
    }
    let asked: Vec<&str> = paths.iter().flat_map(|&path| [path, "\0"]).collect();
    let attributes = run_with_stdin(
        &reads(worktree, &["check-attr", "--all", "-z", "--stdin"]),
        asked.concat().as_bytes(),
        SCAN_TIMEOUT,
    )?;
    if !attributes.success() {
        return Err(failed("check-attr", &attributes));
    }
    field(&mut hash, &attributes.stdout);
    Ok(IndexPart {
        digest: hexadecimal(&hash.finalize()),
        from_index,
        displaced,
    })
}

/// Whether `path` is one of `paths` and on the disk.
fn stands_there(worktree: &Path, paths: &BTreeSet<&str>, path: &str) -> bool {
    paths.contains(path) && !sparse::is_absent(&worktree.join(path))
}

/// What stands at each path, without following a link ([`Known::find_bytes`]).
///
/// The names are git's, decoded, and `git add` gets them as they are here. So a
/// name with U+FFFD is looked at by these letters: what stands there is what
/// would be staged, whatever bytes were lost.
fn disk_part(worktree: &Path, paths: &BTreeSet<&str>) -> Result<Disk, ShipError> {
    let mut hash = Sha256::new();
    let mut unread = Vec::new();
    let mut gone = Vec::new();
    let root = worktree.canonicalize().map_err(AppError::from)?;
    let mut known = Known::of(root, Instant::now() + SCAN_TIMEOUT);
    for &path in paths {
        field(&mut hash, path.as_bytes());
        let stands = match known.find_bytes(path.as_bytes()) {
            Ok(found) => {
                if matches!(found, Found::Gone) {
                    gone.push(path.to_owned());
                }
                content(worktree, path, found)
            }
            Err(Blocked::Late) => return Err(late()),
            Err(_) => None,
        };
        if stands.is_none() {
            unread.push(path.to_owned());
        }
        field(&mut hash, stands.as_deref().unwrap_or("unread").as_bytes());
    }
    Ok(Disk {
        digest: hexadecimal(&hash.finalize()),
        unread,
        gone,
    })
}

/// The error when the worktree could not be looked at within [`SCAN_TIMEOUT`].
pub(super) fn late() -> ShipError {
    ShipError::new(
        ShipErrorKind::Timeout,
        format!(
            "Looking At The Worktree Took Longer Than {} Seconds And Was Stopped — Refresh Preflight, Then Ship Again.",
            SCAN_TIMEOUT.as_secs()
        ),
    )
}

fn content(worktree: &Path, path: &str, found: Found) -> Option<String> {
    Some(match found {
        Found::Gone => "gone".to_owned(),
        // Two targets can have lost different bytes.
        Found::Link { target } if target.contains(char::REPLACEMENT_CHARACTER) => return None,
        Found::Link { target } => format!("link {target}"),
        Found::Directory { is_empty: true } => "empty".to_owned(),
        // A submodule: `git add` records the commit that is checked out in it.
        Found::Directory { is_empty: false } => {
            format!("commit {}", repo::head_sha(&worktree.join(path)).ok()?)
        }
        // In "all" mode the deny list has measured it. What has grown since is no
        // longer what was sealed, however much of it is read.
        Found::File { file, bytes } => {
            let executable = executable(&file.metadata().ok()?);
            let mut text = Vec::new();
            file.take(deny::MAX_STAGED_FILE_BYTES + 1)
                .read_to_end(&mut text)
                .ok()?;
            let digest = hexadecimal(&Sha256::digest(&text));
            format!("file {executable} {bytes} {digest}")
        }
    })
}

/// The one bit that git looks at.
#[cfg(unix)]
fn executable(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o100 != 0
}

/// Windows has no such bit; git keeps it in the index, which is sealed too.
#[cfg(not(unix))]
fn executable(_: &fs::Metadata) -> bool {
    false
}

/// A commit that a push would send.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnpushedCommit {
    /// The commit.
    pub sha: String,
    /// The first line of its message.
    pub subject: String,
    /// All of its message, without what looks like a secret, and cut in the
    /// middle when it is longer than a hook's output may be.
    pub message: String,
    /// Files it changed; `None` when this repository does not have its trees.
    pub files: Option<u32>,
    /// Files it holds that the deny list would have kept out.
    pub withheld: Vec<SkippedFile>,
}

/// As many commits as a person reads before pressing a button.
const MAX_UNPUSHED: usize = 50;

/// What this repository may leave out of the list of [`unpushed`], because the
/// place that a push goes to has it.
pub(super) enum Has<'a> {
    /// What the refs of `origin` say, but those of other branches are not taken
    /// for a commit of the thread: they can be out of date or written by hand.
    Origin {
        /// The commit the thread began at.
        base_commit: &'a str,
        /// The branch it pushes, and the one that it is compared with.
        branches: [&'a str; 2],
    },
    /// Nothing is known of it: `origin` is fetched from another place.
    Unknown,
}

/// The newest [`MAX_UNPUSHED`] commits of `head` that the place of the push does
/// not have, and whether there are more. By what this repository last heard of
/// `origin`: nobody is asked, also not for the files of a commit in a clone
/// that left them behind.
pub(super) fn unpushed(
    worktree: &Path,
    head: &str,
    has: &Has<'_>,
) -> Result<(Vec<UnpushedCommit>, bool), AppError> {
    let (mut commits, mut more) = match has {
        Has::Unknown => log(worktree, &[head])?,
        Has::Origin {
            base_commit,
            branches,
        } => {
            let [own, base] = branches.map(|branch| format!("refs/remotes/origin/{branch}"));
            // Of a ref that is not there nothing is left out.
            let of_thread = ["--ignore-missing", head, "--not", base_commit, &own, &base];
            let (mut commits, more) = log(worktree, &of_thread)?;
            let (older, more_older) = log(worktree, &[head, "--not", "--remotes=origin"])?;
            let known: HashSet<String> = commits.iter().map(|(sha, ..)| sha.clone()).collect();
            commits.extend(older.into_iter().filter(|(sha, ..)| !known.contains(sha)));
            (commits, more || more_older)
        }
    };
    more |= commits.len() > MAX_UNPUSHED;
    commits.truncate(MAX_UNPUSHED);
    if commits.is_empty() {
        return Ok((Vec::new(), false));
    }
    let asked: Vec<&str> = commits
        .iter()
        .flat_map(|(sha, ..)| [sha.as_str(), "\n"])
        .collect();
    let tree = run_with_env(
        &reads(
            worktree,
            &[
                "diff-tree",
                "--stdin",
                // Also one without a file: what is not printed is not known.
                "--always",
                "-r",
                "-z",
                "--name-status",
                "--root",
                "-c",
                "--no-renames",
                "--ignore-submodules=none",
            ],
        ),
        &no_fetch(),
        Some(asked.concat().as_bytes()),
        SCAN_TIMEOUT,
    )?;
    // It stops at the first commit whose trees are not here.
    let files = files_by_commit(&tree.stdout);
    let commits = commits
        .into_iter()
        .map(|(sha, subject, message)| {
            let own = files.get(&sha);
            let withheld = own
                .into_iter()
                .flatten()
                .filter(|&(_, &kept)| kept)
                .filter_map(|(path, _)| {
                    deny::withheld(path, false, None).map(|reason| SkippedFile {
                        path: path.clone(),
                        reason: reason.to_owned(),
                    })
                })
                .collect();
            UnpushedCommit {
                files: own.map(|all| u32::try_from(all.len()).unwrap_or(u32::MAX)),
                subject: crate::redact::sanitize(&subject),
                message: crate::redact::sanitize(message.trim_end()),
                withheld,
                sha,
            }
        })
        .collect();
    Ok((commits, more))
}

/// The id, the subject and the message of a commit.
type Said = (String, String, String);

/// The newest commits of a range, and whether there are more than
/// [`MAX_UNPUSHED`].
fn log(worktree: &Path, range: &[&str]) -> Result<(Vec<Said>, bool), AppError> {
    let max = format!("--max-count={}", MAX_UNPUSHED + 1);
    let args = [
        &[
            "log",
            "-z",
            "--no-show-signature",
            "--encoding=UTF-8",
            "--format=%H%x00%s%x00%B",
            &max,
        ],
        range,
        &["--"],
    ]
    .concat();
    let log = run_with_env(&reads(worktree, &args), &no_fetch(), None, SCAN_TIMEOUT)?;
    if !log.success() {
        return Err(failed("log", &log));
    }
    let text = String::from_utf8_lossy(&log.stdout);
    let mut fields = text.split('\0');
    let mut commits = Vec::new();
    while let (Some(sha), Some(subject), Some(message)) =
        (fields.next(), fields.next(), fields.next())
    {
        commits.push((sha.to_owned(), subject.to_owned(), message.to_owned()));
    }
    let more = commits.len() > MAX_UNPUSHED;
    commits.truncate(MAX_UNPUSHED);
    Ok((commits, more))
}

/// `git diff-tree --stdin -z --name-status -c`, by commit: each path, and
/// whether the commit holds it. A status (one letter, in a merge one for each
/// parent) is always followed by its path, so an object id that stands where a
/// status is due is a commit, and a file may be named like one. Of a merge git
/// names what neither parent has: the rest is in the commits it merged, which
/// `origin` has or this list names.
fn files_by_commit(raw: &[u8]) -> BTreeMap<String, BTreeMap<String, bool>> {
    let mut all: BTreeMap<String, BTreeMap<String, bool>> = BTreeMap::new();
    let mut commit: Option<String> = None;
    let mut fields = raw
        .split(|&byte| byte == 0)
        .filter(|field| !field.is_empty());
    while let Some(field) = fields.next() {
        let status = String::from_utf8_lossy(field);
        if is_object_id(&status) {
            all.entry(status.to_string()).or_default();
            commit = Some(status.into_owned());
            continue;
        }
        let Some(path) = fields.next() else { break };
        if let Some(sha) = &commit {
            let kept = all
                .entry(sha.clone())
                .or_default()
                .entry(String::from_utf8_lossy(path).into_owned())
                .or_default();
            *kept |= status.bytes().any(|letter| letter != b'D');
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::TempRepo;

    #[test]
    fn test_only_what_the_seal_covers_may_be_staged() {
        let entry = |letters: &str, path: &str| {
            format!("1 {letters} N... 100644 100644 100644 a b {path}\0")
        };
        let read = |text: String| StatusSnapshot::parse(text.as_bytes());
        let before = read(entry("M.", "a.py") + &entry(".M", "b.py") + &entry("D.", ".env"));
        let gone = gone(&before);
        let staged = [String::from("a.py")];
        let all = [String::from("a.py"), String::from("b.py")];
        let told = |after: String, mode, survivors: &[String]| {
            let paths = sealed_paths(&before, survivors);
            strange(&read(after), &paths, &gone, mode)
        };
        let after = || entry("M.", "a.py") + &entry("M.", "b.py") + &entry("D.", ".env");

        assert!(!told(after(), StagingMode::All, &all));
        // `git add b.py` while a commit of the index alone was being made.
        assert!(told(after(), StagingMode::Staged, &staged));
        assert!(!told(
            entry("M.", "a.py") + &entry(".M", "b.py"),
            StagingMode::Staged,
            &staged
        ));
        assert!(told(after() + &entry("A.", "c.py"), StagingMode::All, &all));
        assert!(told(after() + &entry("D.", "c.py"), StagingMode::All, &all));
        // Written again after `git add`.
        assert!(told(entry("MM", "a.py"), StagingMode::All, &all));
        // A shown file that `git add` did not take.
        assert!(told("? a.py\0".to_owned(), StagingMode::All, &all));
        // Files inside a submodule are not committed. The commit in it is.
        let submodule = |own: &str| format!("1 .M {own} 160000 160000 160000 a b a.py\0");
        assert!(!told(submodule("S.MU"), StagingMode::All, &all));
        assert!(told(submodule("SC.."), StagingMode::All, &all));
        // A rename whose old name nobody read.
        let renamed = "2 R. N... 100644 100644 100644 a b R100 a.py\0c.py\0".to_owned();
        assert!(told(renamed, StagingMode::All, &all));
    }

    #[test]
    fn test_a_file_named_like_a_commit_is_a_file() {
        let sha = "177099ad52426ded1889ddba716f5035f98668c9";
        // The last one is a merge that wrote a file neither parent has.
        let raw = format!("{sha}\0A\0{sha}\0D\0.env\0AA\0A\0");
        let read = files_by_commit(raw.as_bytes());
        assert_eq!(
            read[sha],
            BTreeMap::from([
                (sha.to_owned(), true),
                (".env".to_owned(), false),
                ("A".to_owned(), true),
            ])
        );
        assert!(files_by_commit(b"A\0orphan\0").is_empty());
    }

    /// What no test of a whole ship can do: change something between two calls of
    /// one function.
    #[test]
    fn test_a_seal_holds_for_its_branch_its_head_and_its_files_alone() {
        let repo = TempRepo::new("seal-holds");
        repo.write("README.md", "changed\n");
        repo.git(&["add", "README.md"]);
        let survivors = [String::from("README.md")];
        for mode in [StagingMode::All, StagingMode::Staged] {
            let shown = StatusSnapshot::read(repo.root()).unwrap();
            let paths = sealed_paths(&shown, &survivors);
            let seal = Seal::take(repo.root(), &shown, mode, &paths).unwrap();
            let holds = |now: &StatusSnapshot| seal.still_holds(repo.root(), now, &paths).unwrap();
            assert!(holds(&shown));
            assert!(!holds(&StatusSnapshot {
                head: Some("swarm/elsewhere".to_owned()),
                ..shown.clone()
            }));
            assert!(!holds(&StatusSnapshot {
                oid: Some("0".repeat(40)),
                ..shown.clone()
            }));
            // The files alone, and then with the index that has them.
            repo.write("README.md", "swapped\n");
            assert!(!holds(&shown));
            repo.git(&["add", "README.md"]);
            repo.write("README.md", "changed\n");
            assert_eq!(holds(&shown), mode == StagingMode::All);
            repo.git(&["add", "README.md"]);
        }
    }
}
