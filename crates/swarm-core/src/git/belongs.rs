//! Whether a worktree that Swarm made still belongs to the repository that it was
//! made from.
//!
//! Git run in a worktree goes where the `.git` file there says, and an agent can
//! write that file. It can name another repository, whose configuration and hooks
//! git then obeys outside of what the agent was allowed to do, or on Windows a
//! share, to which the user's login is offered. So whoever is about to run git in
//! a worktree of Swarm's, or to let git look into one, asks [`astray`] first, and
//! a new worktree is made from a folder in such a one only after the same question
//! ([`begin_from`]).
//!
//! The answer comes from files alone, and nothing is opened, looked at or resolved
//! because a file says so. What Swarm knows by itself is the worktree's path and
//! the repository's shared directory: git said it of the repository that a person
//! chose ([`begin_from`]). `git worktree add` ties the two together with three
//! files, whose texts must name these two places and nothing else:
//!
//! - `<worktree>/.git`, a regular file: an entry `<shared>/worktrees/<name>`;
//! - `<entry>/gitdir`: that same `.git`;
//! - `<entry>/commondir`: the shared directory.
//!
//! A text is compared as text (`Place`). The one question to the disk that has a
//! name of the text in it is `Known::has_other_name`, in a directory that the
//! text has matched so far.
//!
//! What this does not cover:
//!
//! - A `.git` that is swapped between this look and git's own is not seen.
//! - An agent that may write into the shared directory, which it needs for a
//!   commit of its own, can change the configuration and the hooks there, as any
//!   program of the user can.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use dashmap::DashMap;

use super::inside::{as_name, below, folded, open_regular, read_at_most};
use super::repo;
use crate::error::AppError;

/// Why Swarm runs no git in a worktree of its own. Its text is what a person reads,
/// with a way out that leads to a worktree that belongs again, if there is one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Astray {
    /// Its `.git` is gone or leads elsewhere, and the repository still has a record
    /// of it. `git worktree repair` writes a `.git` that is missing, and would go
    /// where a changed one leads.
    #[error(
        "This Worktree No Longer Belongs To The Repository It Was Made From, So Swarm Runs No Git In It — Move Its `.git` Out Of The Worktree, Run `git worktree repair` In The Repository, Then Refresh."
    )]
    GitFile,
    /// Its `.git` is right, and the record in the repository names another place. Git
    /// finds that record by the `.git`, and writes it anew.
    #[error(
        "The Repository Has Another Place On Record For This Worktree, So Swarm Runs No Git In It — Leave Its `.git` As It Is, Run `git worktree repair` In The Worktree, Then Refresh."
    )]
    WayBack,
    /// No record of the repository's is left that git could mend.
    #[error(
        "The Repository's Own Record Of This Worktree Is Gone Or Was Changed, And `git worktree repair` Does Not Mend That, So Swarm Runs No Git In It — Copy The Files You Need Out Of The Worktree, And Take What Was Committed From Its Branch."
    )]
    Record,
    /// Swarm made a directory, and a link or a file stands there.
    #[error(
        "Something Else Stands Where Swarm Made This Worktree, So Swarm Runs No Git There — Put The Folder Itself Back At That Path, Then Refresh."
    )]
    NotAFolder,
    /// No repository is at the path that a person chose: it was moved, or the path was a
    /// linked worktree of theirs that is gone. Only the changed files
    /// could tell where it is now, and nobody goes where those say.
    #[error(
        "No Repository Is At The Path That This Worktree Was Made From, So Swarm Runs No Git In The Worktree — Move The Repository Back, Or Put A Link To It There, Then Refresh."
    )]
    RepositoryGone,
}

/// The largest `.git` file that git reads, and more than any file of an entry has.
const MAX_FILE: u64 = 1024 * 1024;

/// By a repository's toplevel, its shared directory as git said it once.
static SHARED_DIRS: LazyLock<DashMap<PathBuf, PathBuf>> = LazyLock::new(DashMap::new);

/// A worktree that Swarm made, and the repository it was made from.
#[derive(Debug, Clone)]
struct Made {
    worktree: PathBuf,
    /// Never a worktree of Swarm's itself.
    repo_root: PathBuf,
}

/// By the name of its folder, which has a worker's id in it, each worktree that
/// Swarm made.
static MADE: LazyLock<DashMap<String, Made>> = LazyLock::new(DashMap::new);

fn made_as(folder: &Path) -> Option<String> {
    Some(folded(folder.file_name()?.to_str()?))
}

/// Has Swarm know that it made `worktree` from the repository of `repo_root`: when it
/// is made, and for those of the log at every start, the oldest first.
pub fn remember(repo_root: &Path, worktree: &Path) {
    if let Some(name) = made_as(worktree) {
        let made = Made {
            worktree: worktree.to_owned(),
            repo_root: repository_of(repo_root),
        };
        MADE.insert(name, made);
    }
}

/// The worktree of Swarm's in which `path` is by its name, or that it is.
fn made_around(path: &Path) -> Option<Made> {
    path.ancestors().find_map(|at| {
        let made = MADE.get(&made_as(at)?)?;
        let is_there = made.worktree == at || made.worktree.canonicalize().is_ok_and(|it| it == at);
        is_there.then(|| made.clone())
    })
}

/// [`made_around`] the path of `folder` as it is given. Where a link stands now in
/// place of a worktree, only that path has the worktree's name.
fn made_by_name(folder: &Path) -> Option<Made> {
    let climbs = folder.components().any(|part| part == Component::ParentDir);
    (!climbs).then(|| made_around(folder)).flatten()
}

/// [`made_around`] the real path of `folder`, which is where git runs.
fn made_in_truth(folder: &Path) -> Option<Made> {
    made_around(&folder.canonicalize().ok()?)
}

/// The repository that a worker with `repo_root` is of: that of a worktree of
/// Swarm's for the worktree itself, where an agent can write, and else `repo_root`.
#[must_use = "it only answers"]
pub fn repository_of(repo_root: &Path) -> PathBuf {
    let made = made_as(repo_root).filter(|name| MADE.contains_key(name));
    made.and_then(|_| made_by_name(repo_root).or_else(|| made_in_truth(repo_root)))
        .map_or_else(|| repo_root.to_owned(), |made| made.repo_root)
}

/// Refuses a `folder` that is in a worktree of Swarm's which does not belong, and
/// says in which one git runs there. A link in one worktree can lead into another:
/// then both must belong.
fn must_belong(folder: &Path) -> Result<Option<Made>, AppError> {
    let named = made_by_name(folder);
    let real = made_in_truth(folder);
    for made in named.iter().chain(&real) {
        if let Some(why) = astray(&made.repo_root, &made.worktree)? {
            return Err(AppError::ThreadRead(why.to_string()));
        }
    }
    Ok(real.or(named))
}

/// [`repo::discover_toplevel`] for a folder that a person chose.
///
/// # Errors
///
/// * [`AppError::ThreadRead`]: it is in a worktree of Swarm's that does not belong.
/// * See [`repo::discover_toplevel`] and [`astray`].
pub fn toplevel_of(folder: &Path) -> Result<PathBuf, AppError> {
    must_belong(folder)?;
    repo::discover_toplevel(folder)
}

/// Where a new worktree is made from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Origin {
    /// The checkout that a person chose, at whose `HEAD` it begins.
    pub checkout: PathBuf,
    /// The toplevel of its repository. For the worktree of another worker that is
    /// the one that worker has: git runs there for as long as the new one lives, and
    /// an agent can write in its own worktree.
    pub repo_root: PathBuf,
}

/// The repository of the folder `dir`, for a worktree to be made from. With the same
/// call git says the shared directory, and [`astray`] need not ask for it later.
///
/// # Errors
///
/// See [`toplevel_of`].
pub fn begin_from(dir: &Path) -> Result<Origin, AppError> {
    repo::must_be_absolute(dir)?;
    let made = must_belong(dir)?;
    let location = repo::locate(dir)?;
    let made = made.filter(|made| location.is_toplevel(&made.worktree));
    let checkout = location.toplevel;
    let repo_root = made.map_or_else(|| checkout.clone(), |made| made.repo_root);
    SHARED_DIRS.insert(repo_root.clone(), location.common_dir);
    Ok(Origin {
        checkout,
        repo_root,
    })
}

/// Why git, run in `worktree`, would not go to the repository of `repo_root` that it
/// was made from, or would go to something else too. See the module's doc.
///
/// `None` when it goes there; also when there is no such folder: git says so then,
/// and goes nowhere. And for the repository's own checkout, which Ship refuses with
/// words of its own.
///
/// # Errors
///
/// * [`AppError::Git`] or [`AppError::GitTimeout`]: git cannot say which repository
///   that of `repo_root` is. It is asked there, and never in `worktree`.
/// * [`AppError::Io`]: the worktree or the shared directory cannot be resolved.
pub fn astray(repo_root: &Path, worktree: &Path) -> Result<Option<Astray>, AppError> {
    match fs::symlink_metadata(worktree) {
        Ok(meta) if !meta.is_dir() => return Ok(Some(Astray::NotAFolder)),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return Ok(None);
        }
        looked_at => looked_at?,
    };
    let repo_root = &repository_of(repo_root);
    let known = SHARED_DIRS.get(repo_root).map(|shared| shared.clone());
    if let Some(shared) = known
        && is_tied(repo_root, &shared, worktree).is_ok_and(|tied| tied.is_ok())
    {
        return Ok(None);
    }
    // The repository can have another shared directory since.
    let shared = match repo::locate(repo_root) {
        Ok(location) => location.common_dir,
        Err(error) if is_gone(repo_root, &error) => return Ok(Some(Astray::RepositoryGone)),
        Err(error) => return Err(error),
    };
    SHARED_DIRS.insert(repo_root.clone(), shared.clone());
    Ok(is_tied(repo_root, &shared, worktree)?.err())
}

/// Whether `error`, with which git did not find the repository of `repo_root`, means
/// that none is there.
fn is_gone(repo_root: &Path, error: &AppError) -> bool {
    let is_none = matches!(error, AppError::Git(text) if text.contains(repo::NOT_IN_A_REPOSITORY));
    is_none || repo_root.try_exists().is_ok_and(|exists| !exists)
}

/// Whether the three files tie `worktree` to `shared_dir`, the shared directory of
/// the repository of `repo_root`.
fn is_tied(repo_root: &Path, shared_dir: &Path, worktree: &Path) -> io::Result<Result<(), Astray>> {
    let mut shared = Known::of(shared_dir)?;
    // Git writes real paths. A home that was put behind a link later is still
    // named the way it was, as it is in what Swarm recorded. The shared directory
    // need not be below `repo_root`, but mostly is below a folder that both are in.
    let old = repo_root.ancestors().find_map(|above| {
        let real = above.canonicalize().ok()?;
        Some(above.join(shared.real.strip_prefix(real).ok()?))
    });
    shared.names.extend(old.as_deref().and_then(Place::of));
    shared.given.extend(old);
    let known = Known::of(worktree)?;
    if known.real.join(".git") == shared.real {
        return Ok(Ok(()));
    }
    let named = entry_of(&shared, worktree, &known);
    let tied = named.map_or(Err(Astray::Record), |name| {
        leads_back(&shared, &known, &name)
    });
    Ok(tied.map_err(|why| {
        // By another entry that leads back `git worktree repair` finds the worktree.
        let entries = fs::read_dir(below(&shared.real, b"worktrees"));
        let mut names = entries
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.file_name());
        if names.any(|name| leads_back(&shared, &known, name.as_encoded_bytes()).is_ok()) {
            Astray::GitFile
        } else {
            why
        }
    }))
}

/// The name of the entry of the shared directory to which `<worktree>/.git` leads.
fn entry_of(shared: &Known, given: &Path, worktree: &Known) -> Option<Vec<u8>> {
    let git_file = text_of(&worktree.real, b".git")?;
    let leads_to = git_file.strip_prefix(b"gitdir: ")?;
    // Windows takes a `..` and the name before it out of a path without a look at the
    // disk, also when that name is a link. So there it depends on the way to the
    // worktree where git climbs to: Swarm gives it one, and the entry the real one.
    let from = [&*worktree.real, given];
    let from = if cfg!(windows) { &from[..] } else { &from[..1] };
    let mut names = from.iter().map(|dir| {
        let mut entry = Place::read(leads_to, dir)?;
        let name = entry.parts.pop().filter(|name| as_name(name).is_some())?;
        (entry.parts.pop()? == b"worktrees" && shared.is(&entry)).then_some(name)
    });
    let name = names.next()??;
    names
        .all(|again| again.as_ref() == Some(&name))
        .then_some(name)
}

/// Whether the entry `name` of the shared directory is one of `worktree`.
fn leads_back(shared: &Known, worktree: &Known, name: &[u8]) -> Result<(), Astray> {
    let entries = below(&shared.real, b"worktrees");
    let entry = below(&entries, name);
    // `..` in `commondir` leads back only from a directory that is no link.
    let is_whole = [&entries, &entry].into_iter().all(is_directory)
        && text_of(&entry, b"commondir")
            .and_then(|text| Place::read(&text, &entry))
            .is_some_and(|common| shared.is(&common));
    if !is_whole {
        return Err(Astray::Record);
    }
    let back = text_of(&entry, b"gitdir").and_then(|text| {
        let mut back = Place::read(&text, &entry)?;
        (back.parts.pop()? == b".git").then_some(back)
    });
    if back.is_some_and(|back| worktree.is(&back)) {
        Ok(())
    } else {
        Err(Astray::WayBack)
    }
}

/// The text of the file `name` in `dir` as git reads it, without the line ends behind
/// it. `None` for anything but a regular file.
fn text_of(dir: &Path, name: &[u8]) -> Option<Vec<u8>> {
    let (mut file, _) = open_regular(&below(dir, name)).ok()?;
    let mut text = read_at_most(&mut file, MAX_FILE).ok()??;
    while text.pop_if(|last| matches!(last, b'\r' | b'\n')).is_some() {}
    Some(text)
}

/// Whether a directory stands there that is no link.
fn is_directory(path: &PathBuf) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
}

/// An absolute path in the one form in which two of them are compared: where it
/// begins, and its parts. No `..` is left in it, and none is taken away that stood
/// behind a name, because that name can be a link.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Place {
    /// `/`; on Windows a drive (`c:`) or a machine and its share (`\\host\share`),
    /// in lower case.
    begins: Vec<u8>,
    parts: Vec<Vec<u8>>,
}

impl Place {
    fn of(path: &Path) -> Option<Self> {
        Self::absolute(path.as_os_str().as_encoded_bytes()).ok()?
    }

    /// Where `text`, which stands in a file of the directory `dir`, leads git. The
    /// directory above, to which each `..` at the beginning climbs, is resolved, and
    /// is one of Swarm's own path.
    fn read(text: &[u8], dir: &Path) -> Option<Self> {
        match Self::absolute(text) {
            Ok(place) => place,
            Err(relative) => {
                let (mut above, mut rest) = (dir, relative);
                while let Some(behind) = rest.strip_prefix(b"..")
                    && behind.first().is_none_or(is_separator)
                {
                    above = above.parent()?;
                    rest = behind.get(1..).unwrap_or_default();
                }
                Self::of(&above.canonicalize().ok()?)?.go_on(rest)
            }
        }
    }

    /// `path` when it is absolute, `None` in it when it cannot be compared, and
    /// `Err` with `path` when git takes it for a relative one.
    #[cfg(unix)]
    fn absolute(path: &[u8]) -> Result<Option<Self>, &[u8]> {
        let rest = path.strip_prefix(b"/").ok_or(path)?;
        let begins = b"/".to_vec();
        Ok(Self {
            begins,
            parts: Vec::new(),
        }
        .go_on(rest))
    }

    #[cfg(windows)]
    fn absolute(path: &[u8]) -> Result<Option<Self>, &[u8]> {
        if !path.first().is_some_and(is_separator) && path.get(1) != Some(&b':') {
            return Err(path);
        }
        let Ok(text) = str::from_utf8(path) else {
            return Ok(None);
        };
        let text = text.replace('/', r"\");
        let plain = text.strip_prefix(r"\\?\").map(|verbatim| {
            let share = verbatim
                .split_at_checked(4)
                .filter(|(unc, _)| unc.eq_ignore_ascii_case(r"UNC\"));
            share.map_or_else(|| verbatim.to_owned(), |(_, share)| format!(r"\\{share}"))
        });
        let text = plain.unwrap_or(text);
        let ends = if let Some(share) = text.strip_prefix(r"\\") {
            let mut at = share.match_indices('\\').map(|(at, _)| at + 2);
            at.next().map(|_| at.next().unwrap_or(text.len()))
        } else {
            // `C:x` is a path of wherever that drive stands.
            (text.as_bytes().get(1..3) == Some(br":\")).then_some(2)
        };
        Ok(ends.and_then(|ends| {
            let (begins, rest) = text.split_at(ends);
            Self {
                begins: begins.to_lowercase().into_bytes(),
                parts: Vec::new(),
            }
            .go_on(rest.as_bytes())
        }))
    }

    /// `self` with the names of `rest` behind it, or `None` when a `..` is there.
    fn go_on(mut self, rest: &[u8]) -> Option<Self> {
        for part in rest.split(is_separator) {
            match part {
                b"" | b"." => {}
                b".." => return None,
                name => self.parts.push(name.to_vec()),
            }
        }
        Some(self)
    }
}

const fn is_separator(byte: &u8) -> bool {
    *byte == b'/' || cfg!(windows) && *byte == b'\\'
}

/// A directory that Swarm knows by itself.
struct Known {
    /// Canonical.
    real: PathBuf,
    /// The ways to write it, the real one first.
    names: Vec<Place>,
    /// The ways to it that Swarm has on record.
    given: Vec<PathBuf>,
}

impl Known {
    fn of(path: &Path) -> io::Result<Self> {
        let real = path.canonicalize()?;
        let names = [&real, path].into_iter().filter_map(Place::of).collect();
        let given = vec![path.to_owned()];
        Ok(Self { real, names, given })
    }

    fn is(&self, place: &Place) -> bool {
        self.names.contains(place) || self.has_other_name(place) || self.was_real(place)
    }

    /// Whether `place` was the real path before a folder on the way was put behind a
    /// link: a recorded one that goes through another link higher up, which git
    /// resolved. It still leads here.
    fn was_real(&self, place: &Place) -> bool {
        self.given.iter().any(|given| {
            given.ancestors().skip(1).any(|above| {
                let real = above.canonicalize().ok();
                let rest = given.strip_prefix(above).ok();
                let was = real.zip(rest).map(|(real, rest)| real.join(rest));
                was.as_deref().and_then(Place::of).as_ref() == Some(place)
            })
        })
    }

    /// Whether `place` differs from the real path only by names that the system
    /// has for the same directories: in another case, or a short one (`RUNNER~1`).
    /// Each is asked for in the directory above it, which is a known one, and no
    /// link is followed. A share of Linux and some folders of Windows hold `A` and
    /// `a` beside each other, so the case is not just passed over.
    fn has_other_name(&self, place: &Place) -> bool {
        let Some(real) = self.names.first() else {
            return false;
        };
        let above: Vec<&Path> = self.real.ancestors().skip(1).collect();
        (&real.begins, real.parts.len()) == (&place.begins, place.parts.len())
            && real
                .parts
                .iter()
                .zip(&place.parts)
                .zip(above.iter().rev())
                .all(|((real, said), above)| real == said || is_one(above, real, said))
    }
}

/// Whether the directory `real` in `above` is also called `said`.
fn is_one(above: &Path, real: &[u8], said: &[u8]) -> bool {
    let (Ok(name), Ok(also)) = (str::from_utf8(real), str::from_utf8(said)) else {
        return false;
    };
    let may_be_short = cfg!(windows) && also.contains('~') && as_name(said).is_some();
    let there = below(above, said);
    (may_be_short || folded(name) == folded(also))
        && is_directory(&there)
        && there
            .canonicalize()
            .is_ok_and(|there| there == above.join(name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::cli::{CREATE_TIMEOUT, args_in, run};
    use crate::git::test_support::{TempRepo, git_in, link_dir, write_file};

    fn text(path: &Path) -> String {
        path.display().to_string()
    }

    fn still_belongs(repo_root: &Path, worktree: &Path) -> Result<bool, AppError> {
        astray(repo_root, worktree).map(|why| why.is_none())
    }

    /// A worktree `at` of the repository at `root`, made with `more` options of git.
    fn made(root: &Path, at: &Path, more: &[&str]) {
        let at = text(at);
        let add = ["worktree", "add", "-q", "-b", "swarm/a", &at];
        git_in(root, &[more, &add].concat());
    }

    /// Where a person has a repository and Swarm a worktree of it.
    type Form = fn(&TempRepo) -> Option<(PathBuf, PathBuf)>;

    const FORMS: &[(&str, Form)] = &[
        ("an ordinary one", |repo| {
            let worktree = repo.base().join("wt");
            made(repo.root(), &worktree, &[]);
            Some((repo.root().to_owned(), worktree))
        }),
        ("of a linked worktree", |repo| {
            let (root, worktree) = (repo.add_worktree("linked", "own"), repo.base().join("wt"));
            made(&root, &worktree, &[]);
            Some((root, worktree))
        }),
        ("of a submodule", |repo| {
            let above = TempRepo::new("belongs-above");
            let from = text(repo.root());
            let add = ["-c", "protocol.file.allow=always", "submodule", "add", "-q"];
            above.git(&[&add[..], &[&from, "lib"]].concat());
            // It goes where the other one is, and with it.
            let moved = repo.base().join("above");
            fs::rename(above.root(), &moved).unwrap();
            let worktree = repo.base().join("wt");
            made(&moved.join("lib"), &worktree, &[]);
            Some((moved.join("lib"), worktree))
        }),
        ("of a subfolder", |repo| {
            repo.write("a/b/c.txt", "c\n");
            let root = begin_from(&repo.root().join("a/b")).unwrap().repo_root;
            assert_eq!(
                root.canonicalize().unwrap(),
                repo.root().canonicalize().unwrap()
            );
            made(&root, &repo.base().join("wt"), &[]);
            Some((root, repo.base().join("wt")))
        }),
        ("with its git directory elsewhere", |repo| {
            let elsewhere = text(&repo.base().join("dot-git"));
            repo.git(&["init", "-q", "--separate-git-dir", &elsewhere]);
            made(repo.root(), &repo.base().join("wt"), &[]);
            Some((repo.root().to_owned(), repo.base().join("wt")))
        }),
        // A git before 2.48 does not know the setting, and writes absolute ones.
        ("by relative paths", |repo| {
            let worktree = repo.base().join("trees/deep/wt");
            let relative = ["-c", "worktree.useRelativePaths=true"];
            made(repo.root(), &worktree, &relative);
            Some((repo.root().to_owned(), worktree))
        }),
        ("by relative paths, behind a link", |repo| {
            let (real, home) = (repo.base().join("real"), repo.base().join("home"));
            fs::create_dir(&real).unwrap();
            link_dir(&real, &home);
            let relative = ["-c", "worktree.useRelativePaths=true"];
            made(repo.root(), &home.join("wt"), &relative);
            Some((repo.root().to_owned(), home.join("wt")))
        }),
        ("with names of every kind", |repo| {
            let (root, trees) = (
                repo.base().join("Prüfung 🦀 (1)"),
                repo.base().join("Bäume & more"),
            );
            fs::rename(repo.root(), &root).unwrap();
            made(&root, &trees.join("w ü 🦀"), &[]);
            Some((root, trees.join("w ü 🦀")))
        }),
        ("with more than 260 characters", |repo| {
            let deep = ["w".repeat(100), "t".repeat(100)].join("/");
            let (short, worktree) = (
                repo.add_worktree("wt", "swarm/a"),
                repo.base().join(deep).join("wt"),
            );
            fs::create_dir_all(worktree.parent().unwrap()).unwrap();
            fs::rename(short, &worktree).unwrap();
            // As `git worktree repair` would, where git has room for such a path.
            let back = fs::canonicalize(repo.base()).unwrap();
            let rest = worktree.strip_prefix(repo.base()).unwrap();
            let back = text(&back.join(rest).join(".git"));
            write_file(&repo.root().join(".git/worktrees/wt"), "gitdir", &back);
            Some((repo.root().to_owned(), worktree))
        }),
        ("in a home behind a link", |repo| {
            let (real, home) = (repo.base().join("real"), repo.base().join("home"));
            fs::create_dir(&real).unwrap();
            fs::rename(repo.root(), real.join("repo")).unwrap();
            link_dir(&real, &home);
            made(&home.join("repo"), &home.join("trees/wt"), &[]);
            Some((home.join("repo"), home.join("trees/wt")))
        }),
        ("in a home that was put behind a link since", |repo| {
            let (home, later) = (repo.base().join("home"), repo.base().join("later"));
            fs::create_dir(&home).unwrap();
            fs::rename(repo.root(), home.join("repo")).unwrap();
            made(&home.join("repo"), &home.join("trees/wt"), &[]);
            fs::rename(&home, &later).unwrap();
            link_dir(&later, &home);
            Some((home.join("repo"), home.join("trees/wt")))
        }),
        ("behind a link, in a home behind another since", |repo| {
            let (real, way) = (repo.base().join("real"), repo.base().join("way"));
            fs::create_dir_all(real.join("home")).unwrap();
            link_dir(&real, &way);
            fs::rename(repo.root(), real.join("home/repo")).unwrap();
            let home = way.join("home");
            made(&home.join("repo"), &home.join("trees/wt"), &[]);
            fs::rename(real.join("home"), real.join("later")).unwrap();
            link_dir(&real.join("later"), &real.join("home"));
            Some((home.join("repo"), home.join("trees/wt")))
        }),
        (
            "of a linked worktree, in a home behind a link since",
            |repo| {
                let (home, later) = (repo.base().join("home"), repo.base().join("later"));
                fs::create_dir(&home).unwrap();
                fs::rename(repo.root(), home.join("repo")).unwrap();
                let linked = home.join("linked");
                made(&home.join("repo"), &linked, &[]);
                let add = ["worktree", "add", "-q", "-b", "swarm/b", "../trees/wt"];
                git_in(&linked, &add);
                fs::rename(&home, &later).unwrap();
                link_dir(&later, &home);
                Some((linked, home.join("trees/wt")))
            },
        ),
        ("locked", |repo| {
            let worktree = repo.add_worktree("wt", "swarm/a");
            repo.git(&["worktree", "lock", "--reason", "x", &text(&worktree)]);
            Some((repo.root().to_owned(), worktree))
        }),
        ("moved by git", |repo| {
            let (old, new) = (repo.add_worktree("wt", "swarm/a"), repo.base().join("new"));
            repo.git(&["worktree", "move", &text(&old), &text(&new)]);
            Some((repo.root().to_owned(), new))
        }),
        ("moved by hand and repaired", |repo| {
            let (old, new) = (repo.add_worktree("wt", "swarm/a"), repo.base().join("new"));
            fs::rename(&old, &new).unwrap();
            repo.git(&["worktree", "repair", &text(&new)]);
            Some((repo.root().to_owned(), new))
        }),
        ("of a repository that was moved, repaired", |repo| {
            let (worktree, root) = (repo.add_worktree("wt", "swarm/a"), repo.base().join("new"));
            fs::rename(repo.root(), &root).unwrap();
            git_in(&root, &["worktree", "repair", &text(&worktree)]);
            Some((root, worktree))
        }),
        #[cfg(windows)]
        ("on a share", |repo| {
            let share = text(repo.base()).replacen(':', "$", 1);
            let base = PathBuf::from(format!(r"\\localhost\{share}"));
            let root = base.join("repo");
            // Git asks for a `safe.directory` there, and not everybody has the share.
            if repo::locate(&root).is_err() {
                println!("skipped: no repository at {}", root.display());
                return None;
            }
            made(&root, &base.join("wt"), &[]);
            Some((root, base.join("wt")))
        }),
        #[cfg(windows)]
        ("by the verbatim names", |repo| {
            let base = repo.base().canonicalize().unwrap();
            let worktree = repo.add_worktree("wt", "swarm/a");
            let name = worktree.file_name().unwrap();
            Some((repo.root().to_owned(), base.join(name)))
        }),
        #[cfg(windows)]
        ("in another case", |repo| {
            let worktree = repo.add_worktree("wt", "swarm/a");
            respell(repo, |name| name.to_uppercase());
            Some((repo.root().to_owned(), worktree))
        }),
        #[cfg(windows)]
        ("by short names", |repo| {
            use crate::test_support::short_name;
            repo.add_worktree("wt", "swarm/a");
            let name = |path: &Path| path.file_name().unwrap().to_str().unwrap().to_owned();
            let long = name(repo.base());
            let Some(short) = short_name(repo.base()) else {
                println!("skipped: this volume has no short names");
                return None;
            };
            respell(repo, |path| path.replace(&long, &name(&short)));
            Some((short.join("repo"), short.join("wt")))
        }),
    ];

    /// Writes the paths of the three files of the worktree `wt` another way, all but
    /// the last parts, which Swarm takes by their names.
    #[cfg(windows)]
    fn respell(repo: &TempRepo, how: impl Fn(&str) -> String) {
        let entry = repo.root().join(".git/worktrees/wt");
        for (file, last) in [
            (repo.base().join("wt/.git"), "/worktrees/"),
            (entry.join("gitdir"), "/.git"),
        ] {
            let said = fs::read_to_string(&file).unwrap();
            let path = said.strip_prefix("gitdir: ").unwrap_or(&said);
            let lead = said.strip_suffix(path).unwrap();
            let (path, last) = path.split_at(path.rfind(last).unwrap());
            fs::write(&file, format!("{lead}{}{last}", how(path))).unwrap();
        }
    }

    /// In every form that people have, git works in the worktree and Swarm lets it,
    /// and neither does once the file names another repository.
    #[test]
    fn test_a_worktree_that_git_made_belongs_in_every_form() {
        for (what, form) in FORMS {
            let repo = TempRepo::new("belongs");
            let Some((root, worktree)) = form(&repo) else {
                continue;
            };
            // Git for Windows cannot work in a folder with a long path.
            let has_room = cfg!(unix) || text(&worktree).len() < 248;
            if has_room {
                git_in(&worktree, &["status"]);
            }
            assert!(still_belongs(&root, &worktree).unwrap(), "{what}");
            assert!(still_belongs(&root, &worktree).unwrap(), "{what}, again");
            // As after a restart.
            SHARED_DIRS.remove(&root);
            assert!(still_belongs(&root, &worktree).unwrap(), "{what}, anew");
            let other = TempRepo::new("belongs-other");
            let leads = format!("gitdir: {}\n", text(&other.root().join(".git")));
            fs::write(worktree.join(".git"), leads).unwrap();
            if has_room {
                git_in(&worktree, &["rev-parse", "HEAD"]);
            }
            assert!(!still_belongs(&root, &worktree).unwrap(), "{what}, changed");
        }
    }

    /// A worktree `wt` of `repo`, and what an agent can put in the place of one of
    /// the files that tie it.
    struct Tied<'a> {
        repo: &'a TempRepo,
        worktree: PathBuf,
        entry: PathBuf,
    }

    impl Tied<'_> {
        /// Has `.git` lead to `to`.
        fn leads(&self, to: impl AsRef<str>) {
            write_file(
                &self.worktree,
                ".git",
                &format!("gitdir: {}\n", to.as_ref()),
            );
        }

        /// The path of the entry as git wrote it.
        fn said(&self) -> String {
            let said = fs::read_to_string(self.worktree.join(".git")).unwrap();
            said.trim_end().strip_prefix("gitdir: ").unwrap().to_owned()
        }

        fn without_git(&self) -> PathBuf {
            fs::remove_file(self.worktree.join(".git")).unwrap();
            self.worktree.join(".git")
        }
    }

    type Change = fn(&Tied<'_>);

    const CHANGES: &[(&str, Astray, Change)] = &[
        ("a repository in the worktree", Astray::GitFile, |at| {
            git_in(&at.worktree, &["init", "-q", "own"]);
            at.leads("own/.git");
        }),
        ("the shared directory itself", Astray::GitFile, |at| {
            at.leads(text(&at.repo.root().join(".git")));
        }),
        ("another entry", Astray::GitFile, |at| {
            at.repo.add_worktree("other", "swarm/b");
            at.leads(at.said().replace("worktrees/wt", "worktrees/other"));
        }),
        ("an entry that is not there", Astray::GitFile, |at| {
            at.leads(at.said() + "x")
        }),
        ("no entry", Astray::GitFile, |at| {
            at.leads(at.said().strip_suffix("/wt").unwrap())
        }),
        ("below the entry", Astray::GitFile, |at| {
            at.leads(at.said() + "/refs")
        }),
        // The names are right, and one of them could be a link.
        ("around by a name and back", Astray::GitFile, |at| {
            at.leads(at.said().replace("worktrees/wt", "worktrees/x/../wt"));
        }),
        ("out by a link and back", Astray::GitFile, |at| {
            let out = at.repo.base().join("out/deep");
            fs::create_dir_all(&out).unwrap();
            link_dir(&out, &at.worktree.join("link"));
            at.leads("link/../../repo/.git/worktrees/wt");
        }),
        ("above the root", Astray::GitFile, |at| {
            at.leads("../".repeat(99) + "repo/.git/worktrees/wt");
        }),
        ("more than the entry", Astray::GitFile, |at| {
            at.leads(at.said() + "\nx")
        }),
        ("an entry with a NUL", Astray::GitFile, |at| {
            at.leads(at.said() + "\0x")
        }),
        ("a space more", Astray::GitFile, |at| {
            at.leads(format!(" {}", at.said()))
        }),
        ("not what git writes", Astray::GitFile, |at| {
            write_file(&at.worktree, ".git", &at.said())
        }),
        ("bytes that are no text", Astray::GitFile, |at| {
            fs::write(at.worktree.join(".git"), b"gitdir: /\xff\xfe\n").unwrap();
        }),
        ("an empty file", Astray::GitFile, |at| {
            write_file(&at.worktree, ".git", "")
        }),
        ("nothing", Astray::GitFile, |at| drop(at.without_git())),
        ("a file over 1 MiB", Astray::GitFile, |at| {
            let said = at.said();
            at.leads(said + &"\n".repeat(1024 * 1024));
        }),
        ("a folder", Astray::GitFile, |at| {
            fs::create_dir(at.without_git()).unwrap();
            git_in(&at.worktree, &["init", "-q"]);
        }),
        ("a link to a folder", Astray::GitFile, |at| {
            link_dir(&at.repo.root().join(".git"), &at.without_git());
        }),
        ("a link to the entry", Astray::GitFile, |at| {
            link_dir(&at.entry, &at.without_git())
        }),
        #[cfg(unix)]
        ("a link to a file that would do", Astray::GitFile, |at| {
            let kept = at.repo.base().join("kept");
            fs::rename(at.worktree.join(".git"), &kept).unwrap();
            std::os::unix::fs::symlink(&kept, at.worktree.join(".git")).unwrap();
        }),
        // On macOS it is the same one.
        #[cfg(target_os = "linux")]
        ("an entry in another case", Astray::GitFile, |at| {
            at.leads(at.said().replace("/repo/", "/REPO/"));
        }),
        ("a worktree that is a link", Astray::NotAFolder, |at| {
            let away = at.repo.base().join("away");
            fs::rename(&at.worktree, &away).unwrap();
            link_dir(&away, &at.worktree);
        }),
        ("a worktree that is a file", Astray::NotAFolder, |at| {
            fs::remove_dir_all(&at.worktree).unwrap();
            fs::write(&at.worktree, "").unwrap();
        }),
        (
            "an entry that names another worktree",
            Astray::WayBack,
            |at| {
                let other = text(&at.repo.base().join("other/.git"));
                write_file(&at.entry, "gitdir", &other);
            },
        ),
        ("an entry that names no `.git`", Astray::WayBack, |at| {
            write_file(&at.entry, "gitdir", &text(&at.worktree));
        }),
        ("an entry without a way back", Astray::WayBack, |at| {
            fs::remove_file(at.entry.join("gitdir")).unwrap();
        }),
        (
            "an entry of another shared directory",
            Astray::Record,
            |at| {
                let other = TempRepo::new("belongs-shared");
                write_file(&at.entry, "commondir", &text(&other.root().join(".git")));
            },
        ),
        (
            "an entry with its own shared directory",
            Astray::Record,
            |at| {
                write_file(&at.entry, "commondir", ".\n");
            },
        ),
        (
            "an entry without a shared directory",
            Astray::Record,
            |at| {
                fs::remove_file(at.entry.join("commondir")).unwrap();
            },
        ),
        ("an entry that is a link", Astray::Record, |at| {
            let away = at.repo.base().join("away");
            fs::rename(&at.entry, &away).unwrap();
            link_dir(&away, &at.entry);
        }),
        (
            "a changed `.git` and a changed way back",
            Astray::Record,
            |at| {
                at.leads(at.said() + "x");
                write_file(&at.entry, "gitdir", &text(&at.repo.root().join(".git")));
            },
        ),
        ("an entry that is gone", Astray::Record, |at| {
            fs::remove_dir_all(&at.entry).unwrap();
        }),
    ];

    /// The ways to name a share, or a device that leads to one. All of them name this
    /// machine, if anybody goes there.
    #[cfg(windows)]
    const SHARES: &[&str] = &[
        r"//localhost/C$/x",
        r"\\localhost\C$\x",
        "//?/UNC/localhost/C$/x",
        r"\\.\unc\localhost\C$\x",
        r"\??\UNC\localhost\C$\x",
        "/??/unc/localhost/C$/x",
        r"\\.\globalroot\device\mup\localhost\C$\x",
        r"\\.\global\unc\localhost\C$\x",
        r"\\.\C:\..\unc\localhost\C$\x",
        "//localhost",
        "//",
    ];

    fn tied(repo: &TempRepo) -> Tied<'_> {
        let at = Tied {
            repo,
            worktree: repo.add_worktree("wt", "swarm/a"),
            entry: repo.root().join(".git/worktrees/wt"),
        };
        assert!(still_belongs(repo.root(), &at.worktree).unwrap());
        at
    }

    /// And whoever does what the refusal says has a worktree that belongs again, but
    /// for the one refusal that says that git does not mend it.
    #[test]
    fn test_a_changed_worktree_does_not_belong_until_the_advice_is_followed() {
        for (what, why, change) in CHANGES {
            let repo = TempRepo::new("astray");
            let at = tied(&repo);
            repo.git(&["worktree", "lock", &text(&at.worktree)]);
            change(&at);
            let asked = || astray(repo.root(), &at.worktree).unwrap();
            assert_eq!(asked(), Some(*why), "{what}");
            let git_file = at.worktree.join(".git");
            match why {
                Astray::GitFile | Astray::Record => {
                    if fs::symlink_metadata(&git_file).is_ok() {
                        fs::rename(&git_file, repo.base().join("moved-out")).unwrap();
                    }
                    // It fails where git finds nothing to repair.
                    let _ = run(
                        &args_in(repo.root(), &["worktree", "repair"]),
                        CREATE_TIMEOUT,
                    );
                }
                Astray::WayBack => drop(git_in(&at.worktree, &["worktree", "repair"])),
                Astray::NotAFolder => {
                    let away = repo.base().join("away");
                    if !away.exists() {
                        continue;
                    }
                    let link = fs::remove_dir(&at.worktree);
                    link.or_else(|_| fs::remove_file(&at.worktree)).unwrap();
                    fs::rename(away, &at.worktree).unwrap();
                }
                Astray::RepositoryGone => unreachable!(),
            }
            let is_mended = *why != Astray::Record;
            assert_eq!(asked().is_none(), is_mended, "{what}, as advised");
        }
    }

    /// A person renames the repository's folder and has git repair the worktree. Git
    /// works there, but only the worktree's own files say where the repository is.
    #[test]
    fn test_a_repository_that_was_moved_is_asked_for_and_not_looked_for() {
        for is_put_back in [false, true] {
            for is_repaired in [false, true] {
                let repo = TempRepo::new("belongs-moved");
                let at = tied(&repo);
                let (root, new) = (repo.root(), repo.base().join("new"));
                fs::rename(root, &new).unwrap();
                if is_repaired {
                    git_in(&new, &["worktree", "repair", &text(&at.worktree)]);
                    git_in(&at.worktree, &["status"]);
                }
                let asked = || astray(root, &at.worktree).unwrap();
                assert_eq!(asked(), Some(Astray::RepositoryGone));
                // A folder without a repository is none either.
                fs::create_dir(root).unwrap();
                assert_eq!(asked(), Some(Astray::RepositoryGone));
                fs::remove_dir(root).unwrap();
                if !is_put_back {
                    link_dir(&new, root);
                    assert_eq!(asked(), None, "{is_repaired}");
                    continue;
                }
                fs::rename(&new, root).unwrap();
                if is_repaired {
                    assert_eq!(asked(), Some(Astray::GitFile));
                    fs::remove_file(at.worktree.join(".git")).unwrap();
                    repo.git(&["worktree", "repair"]);
                }
                assert_eq!(asked(), None, "{is_repaired}");
            }
        }
    }

    /// The worktree of one worker is the folder of another one.
    #[test]
    fn test_what_is_made_from_a_worktree_of_swarms_is_of_its_repository() {
        let repo = TempRepo::new("belongs-nested");
        let first = repo.add_worktree("w-0a1b2c3d", "swarm/a");
        write_file(&first, "a/b.txt", "b\n");
        let of_checkout = begin_from(&first).unwrap();
        assert_eq!(of_checkout.repo_root, of_checkout.checkout, "not known");
        remember(repo.root(), &first);
        for folder in [&first, &first.join("a")] {
            let begun = begin_from(folder).unwrap();
            assert_eq!(begun.repo_root, repo.root());
            assert_eq!(begun.checkout, of_checkout.checkout);
        }
        // An old log has the worktree for the repository of the second one.
        let second = repo.base().join("w-4e5f6071");
        git_in(
            &first,
            &["worktree", "add", "-q", "-b", "swarm/b", &text(&second)],
        );
        remember(&first, &second);
        assert_eq!(repository_of(&second), repo.root());
        assert_eq!(astray(&first, &second).unwrap(), None);

        let theirs = TempRepo::new("belongs-theirs");
        let leads = format!("gitdir: {}\n", text(&theirs.root().join(".git")));
        write_file(&first, ".git", &leads);
        for folder in [&first, &first.join("a")] {
            let said = AppError::ThreadRead(Astray::GitFile.to_string()).to_string();
            assert_eq!(begin_from(folder).unwrap_err().to_string(), said);
            assert_eq!(toplevel_of(folder).unwrap_err().to_string(), said);
        }
        // The other one does not depend on it, nor on whether it is there.
        assert_eq!(astray(&first, &second).unwrap(), None);
        let out_of_it = first.join("../repo");
        assert!(
            made_by_name(&out_of_it).is_none(),
            "a path that leads out of it"
        );
        // A link in its place leads to a folder that has another name.
        let moved = repo.base().join("moved");
        fs::rename(&first, &moved).unwrap();
        link_dir(theirs.root(), &first);
        for folder in [&first, &first.join("a")] {
            let said = AppError::ThreadRead(Astray::NotAFolder.to_string()).to_string();
            assert_eq!(begin_from(folder).unwrap_err().to_string(), said);
        }
        fs::remove_dir(&first)
            .or_else(|_| fs::remove_file(&first))
            .unwrap();
        fs::rename(&moved, &first).unwrap();
        fs::remove_dir_all(&first).unwrap();
        SHARED_DIRS.remove(repo.root());
        assert_eq!(astray(&first, &second).unwrap(), None);
        // A folder of a person's with such a name is not taken for it.
        let own = repo.base().join("theirs/w-0a1b2c3d");
        repo.git(&["clone", "-q", ".", &text(&own)]);
        assert_eq!(
            repository_of(&own.canonicalize().unwrap()),
            own.canonicalize().unwrap()
        );
    }

    /// An agent can put a link in its worktree, and git runs where it leads.
    #[test]
    fn test_a_link_from_one_worktree_into_another_needs_both_to_belong() {
        let repo = TempRepo::new("belongs-link");
        let other = TempRepo::new("belongs-link-other");
        let from = repo.add_worktree("w-1a2b3c4d", "swarm/from");
        let to = other.add_worktree("w-5e6f7081", "swarm/to");
        remember(repo.root(), &from);
        remember(other.root(), &to);
        let link = from.join("link");
        link_dir(&to, &link);
        let begun = begin_from(&link).unwrap();
        assert_eq!(begun.repo_root, other.root(), "that of where git runs");

        let theirs = TempRepo::new("belongs-link-theirs");
        let leads = format!("gitdir: {}\n", text(&theirs.root().join(".git")));
        let said = AppError::ThreadRead(Astray::GitFile.to_string()).to_string();
        for worktree in [&to, &from] {
            let own = fs::read_to_string(worktree.join(".git")).unwrap();
            write_file(worktree, ".git", &leads);
            assert_eq!(begin_from(&link).unwrap_err().to_string(), said);
            assert_eq!(toplevel_of(&link).unwrap_err().to_string(), said);
            write_file(worktree, ".git", &own);
            assert_eq!(toplevel_of(&link).unwrap(), begun.checkout);
        }
    }

    /// Also the very entry of this repository, by way of a share.
    #[cfg(windows)]
    #[test]
    fn test_no_share_is_the_repository_of_this_machine() {
        let repo = TempRepo::new("astray-share");
        let at = tied(&repo);
        let said = at.said();
        let own = SHARES.iter().map(|share| {
            let to = share.strip_suffix(['x']).unwrap_or(share);
            to.replace("C$", "")
                .trim_end_matches(['/', '\\'])
                .to_owned()
                + "/"
                + &said.replacen(':', "$", 1)
        });
        for to in SHARES.iter().map(|&to| to.to_owned()).chain(own) {
            at.leads(&to);
            assert!(!still_belongs(repo.root(), &at.worktree).unwrap(), "{to}");
            for file in ["gitdir", "commondir"] {
                at.leads(&said);
                assert!(still_belongs(repo.root(), &at.worktree).unwrap());
                let kept = fs::read(at.entry.join(file)).unwrap();
                write_file(&at.entry, file, &to);
                assert!(
                    !still_belongs(repo.root(), &at.worktree).unwrap(),
                    "{file}: {to}"
                );
                fs::write(at.entry.join(file), kept).unwrap();
            }
        }
    }

    /// By a link the way to a worktree can have fewer parts than the real one, and
    /// then a `..` climbs to two places. Git goes to one of them, on Windows to
    /// another one than elsewhere, and only that one counts.
    #[test]
    fn test_a_relative_path_belongs_only_where_git_goes() {
        let repo = TempRepo::new("belongs-climbs");
        let (real, home) = (repo.base().join("a/b/real"), repo.base().join("a/home"));
        fs::create_dir_all(&real).unwrap();
        link_dir(&real, &home);
        let worktree = home.join("wt");
        made(repo.root(), &worktree, &[]);
        assert!(still_belongs(repo.root(), &worktree).unwrap());
        // What stands at the other place is an agent's.
        let entry = "repo/.git/worktrees/wt";
        let copy = |to: &Path| {
            let from = args_in(repo.root(), &["clone", "-q", ".", &text(to)]);
            assert!(run(&from, CREATE_TIMEOUT).unwrap().success());
            made(to, &to.with_file_name("their-wt"), &[]);
            let of = |root: &Path| root.join(".git/worktrees");
            fs::rename(of(to).join("their-wt"), of(to).join("wt")).unwrap();
        };
        copy(&repo.base().join("a/repo"));
        let goes = |climb: &str| {
            write_file(&worktree, ".git", &format!("gitdir: {climb}{entry}\n"));
            let ask = args_in(&worktree, &["rev-parse", "--absolute-git-dir"]);
            let git_dir = run(&ask, CREATE_TIMEOUT).unwrap();
            let goes = PathBuf::from(git_dir.stdout_trimmed()).canonicalize().ok();
            goes == repo.root().join(".git/worktrees/wt").canonicalize().ok()
        };
        for (climb, is_real) in [("../../../../", true), ("../../../", false)] {
            let is_own = goes(climb);
            let belongs = still_belongs(repo.root(), &worktree).unwrap();
            assert!(is_own || !belongs, "{climb}");
            assert_eq!(belongs, is_real && cfg!(unix), "{climb}");
        }
    }

    /// Whoever asks git there next is told that it is gone, as always.
    #[test]
    fn test_a_worktree_that_is_gone_is_not_called_changed() {
        let repo = TempRepo::new("astray-gone");
        let at = tied(&repo);
        fs::remove_dir_all(&at.worktree).unwrap();
        assert!(still_belongs(repo.root(), &at.worktree).unwrap());
        assert!(still_belongs(repo.root(), &at.worktree.join("below")).unwrap());
    }

    /// What was kept of the repository is asked for anew before anybody is refused, and
    /// serves while the folder that a person chose is away.
    #[test]
    fn test_a_repository_whose_shared_directory_moved_is_asked_again() {
        let repo = TempRepo::new("belongs-again");
        let at = tied(&repo);
        let elsewhere = text(&repo.base().join("dot-git"));
        repo.git(&["init", "-q", "--separate-git-dir", &elsewhere]);
        repo.git(&["worktree", "repair", &text(&at.worktree)]);
        git_in(&at.worktree, &["status"]);
        assert!(still_belongs(repo.root(), &at.worktree).unwrap());

        fs::rename(repo.root(), repo.base().join("away")).unwrap();
        assert!(still_belongs(repo.root(), &at.worktree).unwrap());
        at.leads(at.said() + "x");
        let gone = astray(repo.root(), &at.worktree).unwrap();
        assert_eq!(gone, Some(Astray::RepositoryGone));
    }
}
