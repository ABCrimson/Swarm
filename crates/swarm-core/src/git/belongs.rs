//! Whether a worktree that Swarm made still belongs to the repository that it was
//! made from.
//!
//! Git run in a worktree goes where the `.git` file there says, and an agent can
//! write that file. It can name another repository, whose configuration and hooks
//! git then obeys outside of what the agent was allowed to do, or on Windows a
//! share, to which the user's login is offered. So whoever is about to run git in
//! a worktree of Swarm's, or to let git look into one, asks [`still_belongs`]
//! first.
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
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use dashmap::DashMap;

use super::inside::{as_name, below, folded, open_regular, read_at_most};
use super::repo;
use crate::error::AppError;

/// What a person reads of a worktree that does not belong any more. `git worktree
/// repair` writes a `.git` that is missing, and would go where a changed one leads.
pub const ASTRAY: &str = "This Worktree No Longer Belongs To The Repository It Was Made From, So Swarm Runs No Git In It — Move Its `.git` Out Of The Worktree, Run `git worktree repair` In The Repository, Then Refresh.";

/// The largest `.git` file that git reads, and more than any file of an entry has.
const MAX_FILE: u64 = 1024 * 1024;

/// By a repository's toplevel, its shared directory as git said it once.
static SHARED_DIRS: LazyLock<DashMap<PathBuf, PathBuf>> = LazyLock::new(DashMap::new);

/// The toplevel of the repository of `dir`, as [`repo::discover_toplevel`] gives
/// it, for a worktree to be made from. With the same call git says the shared
/// directory, and [`still_belongs`] need not ask for it later.
///
/// # Errors
///
/// See [`repo::discover_toplevel`].
pub fn begin_from(dir: &Path) -> Result<PathBuf, AppError> {
    repo::must_be_absolute(dir)?;
    let location = repo::locate(dir)?;
    SHARED_DIRS.insert(location.toplevel.clone(), location.common_dir);
    Ok(location.toplevel)
}

/// Whether git, run in `worktree`, goes to the repository of `repo_root` that it was
/// made from, and to nothing else. See the module's doc.
///
/// `true` also when there is no such folder: git says so then, and goes nowhere. And
/// for the repository's own checkout, which Ship refuses with words of its own.
///
/// # Errors
///
/// * [`AppError::Git`] or [`AppError::GitTimeout`]: git does not know the
///   repository of `repo_root`. It is asked there, and never in `worktree`.
/// * [`AppError::Io`]: the worktree or the shared directory cannot be resolved.
pub fn still_belongs(repo_root: &Path, worktree: &Path) -> Result<bool, AppError> {
    match fs::symlink_metadata(worktree) {
        // Swarm made a directory, and not a link to one.
        Ok(meta) if !meta.is_dir() => return Ok(false),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return Ok(true);
        }
        looked_at => looked_at?,
    };
    let known = SHARED_DIRS.get(repo_root).map(|shared| shared.clone());
    if let Some(shared) = known
        && is_tied(repo_root, &shared, worktree).unwrap_or(false)
    {
        return Ok(true);
    }
    // The repository can have another shared directory since.
    let shared = repo::locate(repo_root)?.common_dir;
    SHARED_DIRS.insert(repo_root.to_owned(), shared.clone());
    Ok(is_tied(repo_root, &shared, worktree)?)
}

/// Whether the three files tie `worktree` to `shared_dir`, the shared directory of
/// the repository of `repo_root`.
fn is_tied(repo_root: &Path, shared_dir: &Path, worktree: &Path) -> io::Result<bool> {
    let mut shared = Known::of(shared_dir)?;
    // Git writes real paths. A home that was put behind a link later is still
    // named the way it was, as it is in what Swarm recorded.
    if let Ok(root) = repo_root.canonicalize()
        && let Ok(rest) = shared.real.strip_prefix(root)
    {
        shared.names.extend(Place::of(&repo_root.join(rest)));
    }
    let known = Known::of(worktree)?;
    Ok(known.real.join(".git") == shared.real || ties(&shared, worktree, &known).is_some())
}

/// `Some` when they do.
fn ties(shared: &Known, given: &Path, worktree: &Known) -> Option<()> {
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
    if !names.all(|again| again.as_ref() == Some(&name)) {
        return None;
    }
    // `..` in `commondir` leads back only from a directory that is no link.
    let entries = below(&shared.real, b"worktrees");
    let entry = below(&entries, &name);
    if ![&entries, &entry].into_iter().all(is_directory) {
        return None;
    }
    let mut back = Place::read(&text_of(&entry, b"gitdir")?, &entry)?;
    let common = Place::read(&text_of(&entry, b"commondir")?, &entry)?;
    let leads_back = back.parts.pop()? == b".git" && worktree.is(&back) && shared.is(&common);
    leads_back.then_some(())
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
}

impl Known {
    fn of(path: &Path) -> io::Result<Self> {
        let real = path.canonicalize()?;
        let names = [&real, path].into_iter().filter_map(Place::of).collect();
        Ok(Self { real, names })
    }

    fn is(&self, place: &Place) -> bool {
        self.names.contains(place) || self.has_other_name(place)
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
            let root = begin_from(&repo.root().join("a/b")).unwrap();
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
            let short = short_name(repo.base()).filter(|short| name(short) != long);
            let Some(short) = short else {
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

    const CHANGES: &[(&str, Change)] = &[
        ("a repository in the worktree", |at| {
            git_in(&at.worktree, &["init", "-q", "own"]);
            at.leads("own/.git");
        }),
        ("the shared directory itself", |at| {
            at.leads(text(&at.repo.root().join(".git")));
        }),
        ("another entry", |at| {
            at.repo.add_worktree("other", "swarm/b");
            at.leads(at.said().replace("worktrees/wt", "worktrees/other"));
        }),
        ("an entry that is not there", |at| at.leads(at.said() + "x")),
        ("no entry", |at| {
            at.leads(at.said().strip_suffix("/wt").unwrap())
        }),
        ("below the entry", |at| at.leads(at.said() + "/refs")),
        // The names are right, and one of them could be a link.
        ("around by a name and back", |at| {
            at.leads(at.said().replace("worktrees/wt", "worktrees/x/../wt"));
        }),
        ("out by a link and back", |at| {
            let out = at.repo.base().join("out/deep");
            fs::create_dir_all(&out).unwrap();
            link_dir(&out, &at.worktree.join("link"));
            at.leads("link/../../repo/.git/worktrees/wt");
        }),
        ("above the root", |at| {
            at.leads("../".repeat(99) + "repo/.git/worktrees/wt");
        }),
        ("more than the entry", |at| at.leads(at.said() + "\nx")),
        ("an entry with a NUL", |at| at.leads(at.said() + "\0x")),
        ("a space more", |at| at.leads(format!(" {}", at.said()))),
        ("not what git writes", |at| {
            write_file(&at.worktree, ".git", &at.said())
        }),
        ("bytes that are no text", |at| {
            fs::write(at.worktree.join(".git"), b"gitdir: /\xff\xfe\n").unwrap();
        }),
        ("an empty file", |at| write_file(&at.worktree, ".git", "")),
        ("nothing", |at| drop(at.without_git())),
        ("a file over 1 MiB", |at| {
            let said = at.said();
            at.leads(said + &"\n".repeat(1024 * 1024));
        }),
        ("a folder", |at| {
            fs::create_dir(at.without_git()).unwrap();
            git_in(&at.worktree, &["init", "-q"]);
        }),
        ("a link to a folder", |at| {
            link_dir(&at.repo.root().join(".git"), &at.without_git());
        }),
        ("a link to the entry", |at| {
            link_dir(&at.entry, &at.without_git())
        }),
        #[cfg(unix)]
        ("a link to a file that would do", |at| {
            let kept = at.repo.base().join("kept");
            fs::rename(at.worktree.join(".git"), &kept).unwrap();
            std::os::unix::fs::symlink(&kept, at.worktree.join(".git")).unwrap();
        }),
        // On macOS it is the same one.
        #[cfg(target_os = "linux")]
        ("an entry in another case", |at| {
            at.leads(at.said().replace("/repo/", "/REPO/"));
        }),
        ("a worktree that is a link", |at| {
            let away = at.repo.base().join("away");
            fs::rename(&at.worktree, &away).unwrap();
            link_dir(&away, &at.worktree);
        }),
        ("a worktree that is a file", |at| {
            fs::remove_dir_all(&at.worktree).unwrap();
            fs::write(&at.worktree, "").unwrap();
        }),
        ("an entry that names another worktree", |at| {
            let other = text(&at.repo.base().join("other/.git"));
            write_file(&at.entry, "gitdir", &other);
        }),
        ("an entry that names no `.git`", |at| {
            write_file(&at.entry, "gitdir", &text(&at.worktree));
        }),
        ("an entry without a way back", |at| {
            fs::remove_file(at.entry.join("gitdir")).unwrap();
        }),
        ("an entry of another shared directory", |at| {
            let other = TempRepo::new("belongs-shared");
            write_file(&at.entry, "commondir", &text(&other.root().join(".git")));
        }),
        ("an entry with its own shared directory", |at| {
            write_file(&at.entry, "commondir", ".\n");
        }),
        ("an entry without a shared directory", |at| {
            fs::remove_file(at.entry.join("commondir")).unwrap();
        }),
        ("an entry that is a link", |at| {
            let away = at.repo.base().join("away");
            fs::rename(&at.entry, &away).unwrap();
            link_dir(&away, &at.entry);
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

    #[test]
    fn test_a_changed_worktree_does_not_belong() {
        for (what, change) in CHANGES {
            let repo = TempRepo::new("astray");
            let at = tied(&repo);
            change(&at);
            assert!(!still_belongs(repo.root(), &at.worktree).unwrap(), "{what}");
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
        assert!(still_belongs(repo.root(), &at.worktree).is_err(), "no git");
    }
}
