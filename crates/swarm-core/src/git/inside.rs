//! A path of a worktree, looked at and opened without following a link.
//!
//! The worktree is an agent's, and the names come from its repository or from
//! a client, so a name must not be able to lead out: not by `..`, not as an
//! absolute path, and not through a symbolic link or a junction, also when a
//! directory is swapped for one while it is looked at. [`find`] is the only way
//! to open a file of a worktree for a reader.
//!
//! **On Unix** each part is opened from the directory that is already open
//! (`openat` with `O_NOFOLLOW`). A directory that is swapped for a link after
//! it was opened no longer matters. The last part is opened with `O_NONBLOCK`,
//! because opening a pipe would otherwise wait for a writer for ever; the open
//! handle then says whether it is a regular file.
//!
//! **On Windows** each part is looked at from the canonical root. The last one
//! is opened as itself, never as what it points to
//! (`FILE_FLAG_OPEN_REPARSE_POINT`), and then every directory above it is
//! looked at once more: a link that is found now discards what was opened. No
//! handle on a directory is kept, and nothing is opened without sharing, so a
//! read never stands in the way of an agent's `git checkout`. What is left is a
//! link that is put in place and taken away again within one open. It can show
//! an agent's owner only what that agent, who runs as the same user, could have
//! copied into a file.
//!
//! Windows also gives a file a short name, `ENV~1` for `.env`, and opens the
//! file by it. A repository can hold a file whose own name is `ENV~1`, and git
//! then reads `.env` in its place. So a part with a `~` counts only when its
//! directory lists it under that name; otherwise nothing of that name is there.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::Path;

/// What stands at a path of the worktree. Nothing here was reached through a link.
#[derive(Debug)]
pub(super) enum Found {
    /// A regular file, open for reading, and its size when it was opened.
    File { file: File, bytes: u64 },
    /// A symbolic link or a junction: where it points, as text. It is not followed.
    Link { target: String },
    /// A directory. One that cannot be listed is not called empty.
    Directory { is_empty: bool },
    /// Nothing.
    Gone,
}

/// Why a path is not looked at.
#[derive(Debug)]
pub(super) enum Blocked {
    /// It does not name a file inside a worktree, on this system.
    Name,
    /// `at`, a directory on the way, is a link (`.` is the worktree itself).
    BehindLink { at: String },
    /// A device, a pipe or a socket.
    NotAFile,
    /// It could not be looked at or opened.
    Io(io::Error),
}

impl From<io::Error> for Blocked {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// Looks at `rel`, a path with `/` between its parts, below `root` and opens it
/// when it is a regular file.
///
/// `root` must be canonical ([`Path::canonicalize`]): on Windows that makes it
/// verbatim (`\\?\C:\…`), and only a verbatim path has no device names (`NUL`,
/// `CON.txt`).
pub(super) fn find(root: &Path, rel: &str) -> Result<Found, Blocked> {
    find_after(root, rel, &|| {})
}

/// What was seen of the directories of one worktree, by their path in it.
#[derive(Default)]
pub(super) struct Known {
    /// Whether one is a link; `None` when nothing is there.
    links: HashMap<String, Option<bool>>,
    /// [`folded`] names; `None` for a directory that could not be listed.
    names: HashMap<String, Option<HashSet<String>>>,
}

/// How a name leads through the worktree: where git, or any other program that
/// follows links, comes to by it.
pub(super) enum Way<'rel> {
    /// To what has that name.
    Open,
    /// Through this directory, which is a link.
    BehindLink(&'rel str),
    /// To a file of another name, whose short name a part of it is, and perhaps
    /// through this link.
    ShortName { link: Option<&'rel str> },
    /// Nobody knows where: a directory on the way has no name of this system.
    NoName,
}

impl Known {
    /// The way to `rel`, found without following a link.
    pub(super) fn way<'rel>(&mut self, root: &Path, rel: &'rel str) -> Way<'rel> {
        let mut is_short = false;
        let mut start = 0;
        let ends = rel.match_indices('/').map(|(end, _)| end);
        for end in ends.chain([rel.len()]) {
            let (path, part) = (&rel[..end], &rel[start..end]);
            let is_directory = end < rel.len();
            start = end + 1;
            // `root.join` of a name that is a path of its own (`\\host\share`)
            // would leave the worktree, and on Windows reach the network.
            if matches!(part, "" | "." | "..") || (cfg!(windows) && !is_windows_name(part)) {
                if is_directory {
                    return Way::NoName;
                }
                break;
            }
            is_short |= self.is_short_name(root, path);
            if !is_directory {
                break;
            }
            match self.is_link(root, path) {
                Some(false) => {}
                Some(true) if is_short => return Way::ShortName { link: Some(path) },
                Some(true) => return Way::BehindLink(path),
                // Nor is anything below it. A name can have thousands of parts,
                // and each that is looked at is kept with all before it.
                None => break,
            }
        }
        if is_short {
            Way::ShortName { link: None }
        } else {
            Way::Open
        }
    }

    fn is_link(&mut self, root: &Path, path: &str) -> Option<bool> {
        self.links.get(path).copied().unwrap_or_else(|| {
            let meta = fs::symlink_metadata(root.join(path)).ok();
            let is_link = meta.map(|meta| meta.is_symlink());
            self.links.insert(path.to_owned(), is_link);
            is_link
        })
    }

    fn is_short_name(&mut self, root: &Path, path: &str) -> bool {
        let (dir, name) = path.rsplit_once('/').unwrap_or(("", path));
        if !may_be_short_name(name) {
            return false;
        }
        self.names
            .entry(dir.to_owned())
            .or_insert_with(|| names_in(&root.join(dir)).ok())
            .as_ref()
            .is_some_and(|names| !names.contains(&folded(name)))
    }
}

/// The first directory above `rel` that is a link; `known` keeps what was
/// looked at. A name that [`find`] refuses is not looked at, and has none; nor
/// has one that only a short name leads to.
pub(super) fn link_above(root: &Path, rel: &str, known: &mut Known) -> Option<String> {
    match known.way(root, rel) {
        Way::BehindLink(at) => Some(at.to_owned()),
        Way::Open | Way::ShortName { .. } | Way::NoName => None,
    }
}

/// Whether `name` could be the short name of a file with another one.
fn may_be_short_name(name: &str) -> bool {
    cfg!(windows) && name.contains('~')
}

/// The [`folded`] names in `dir`.
fn names_in(dir: &Path) -> io::Result<HashSet<String>> {
    fs::read_dir(dir)?
        .map(|entry| Ok(folded(&entry?.file_name().to_string_lossy())))
        .collect()
}

/// `name` as Windows compares it: without case, one character for one.
fn folded(name: &str) -> String {
    let upper = |c: char| {
        let mut upper = c.to_uppercase();
        upper.next().filter(|_| upper.next().is_none()).unwrap_or(c)
    };
    name.chars().map(upper).collect()
}

/// The whole of `file`, or `None` when it is longer than `max`.
pub(super) fn read_at_most(file: &mut File, max: u64) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    let read = file.take(max.saturating_add(1)).read_to_end(&mut bytes)?;
    Ok((read as u64 <= max).then_some(bytes))
}

/// A regular file at an absolute path outside the worktree (the index); its
/// last part is not followed.
pub(super) fn open_regular(path: &Path) -> io::Result<(File, u64)> {
    let file = system::open_itself(path)?;
    let meta = file.metadata()?;
    if meta.is_file() {
        Ok((file, meta.len()))
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} is not a regular file", path.display()),
        ))
    }
}

/// Whether `part` can be one part of a file's path in a worktree.
///
/// U+FFFD stands for bytes that were lost when the name was decoded, so the
/// name could open another file.
fn is_name(part: &str) -> bool {
    !matches!(part, "" | "." | "..")
        && !part.eq_ignore_ascii_case(".git")
        && !part.contains(['\0', char::REPLACEMENT_CHARACTER])
        && (cfg!(unix) || is_windows_name(part))
}

/// Whether `part` can be a file's own name on Windows: `a.txt:s` is another
/// stream, `C:` another drive, and a dot or a space at the end is dropped.
/// `git~1`, which is mostly the short name of `.git`, git refuses as well.
/// Whether another part with a `~` is a file's own name, only the listing of
/// its directory says ([`may_be_short_name`]).
fn is_windows_name(part: &str) -> bool {
    !part.contains(|c: char| c.is_control() || r#"\:*?"<>|"#.contains(c))
        && !part.ends_with(['.', ' '])
        && !part.eq_ignore_ascii_case("git~1")
}

/// [`find`], with `between` called once at the moment at which a swapped
/// directory would matter most: see the two ways in the module's doc.
fn find_after(root: &Path, rel: &str, between: &dyn Fn()) -> Result<Found, Blocked> {
    let mut above: Vec<&str> = rel.split('/').collect();
    match above.pop() {
        Some(last) if is_name(last) && above.iter().all(|part| is_name(part)) => {
            system::find(root, &above, last, between)
        }
        _ => Err(Blocked::Name),
    }
}

/// The path of the first `parts` for a message: `.` for the worktree itself.
fn at(parts: &[&str]) -> String {
    if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    }
}

#[cfg(unix)]
mod system {
    use std::os::fd::{AsFd, OwnedFd};

    use rustix::fs::{CWD, Dir, Mode, OFlags, openat, readlinkat};
    use rustix::io::Errno;

    use super::{Blocked, File, Found, Path, at, io};

    const DIRECTORY: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);
    const ITSELF: OFlags = OFlags::RDONLY
        .union(OFlags::NOFOLLOW)
        .union(OFlags::NONBLOCK)
        .union(OFlags::NOCTTY)
        .union(OFlags::CLOEXEC);

    pub(super) fn open_itself(path: &Path) -> io::Result<File> {
        Ok(openat(CWD, path, ITSELF, Mode::empty())?.into())
    }

    pub(super) fn find(
        root: &Path,
        above: &[&str],
        last: &str,
        between: &dyn Fn(),
    ) -> Result<Found, Blocked> {
        let mut dir = match openat(CWD, root, DIRECTORY, Mode::empty()) {
            Ok(dir) => dir,
            Err(_) if target(CWD, root).is_some() => {
                return Err(Blocked::BehindLink { at: at(&[]) });
            }
            // A worktree that is gone does not make its files deleted ones.
            Err(errno) => return Err(Blocked::Io(errno.into())),
        };
        for (depth, &part) in above.iter().enumerate() {
            dir = match openat(&dir, part, DIRECTORY, Mode::empty()) {
                Ok(below) => below,
                Err(_) if target(&dir, part).is_some() => {
                    return Err(Blocked::BehindLink {
                        at: at(&above[..=depth]),
                    });
                }
                Err(Errno::NOENT | Errno::NOTDIR) => return Ok(Found::Gone),
                Err(errno) => return Err(Blocked::Io(errno.into())),
            };
        }
        between();
        last_part(&dir, last)
    }

    fn last_part(dir: &OwnedFd, last: &str) -> Result<Found, Blocked> {
        let file: File = match openat(dir, last, ITSELF, Mode::empty()) {
            Ok(file) => file.into(),
            Err(errno) => {
                if let Some(target) = target(dir, last) {
                    return Ok(Found::Link { target });
                }
                return match errno {
                    Errno::NOENT => Ok(Found::Gone),
                    // What opening a socket, or a device without a driver, gives.
                    Errno::NXIO | Errno::NODEV | Errno::OPNOTSUPP => Err(Blocked::NotAFile),
                    errno => Err(Blocked::Io(errno.into())),
                };
            }
        };
        let meta = file.metadata()?;
        if meta.is_dir() {
            Ok(Found::Directory {
                is_empty: Dir::read_from(&file).is_ok_and(|mut entries| {
                    entries.all(|entry| {
                        entry
                            .is_ok_and(|entry| matches!(entry.file_name().to_bytes(), b"." | b".."))
                    })
                }),
            })
        } else if meta.is_file() {
            Ok(Found::File {
                file,
                bytes: meta.len(),
            })
        } else {
            Err(Blocked::NotAFile)
        }
    }

    /// Where the link at `path` points, or `None` when it is no link.
    fn target(dir: impl AsFd, path: impl rustix::path::Arg) -> Option<String> {
        let target = readlinkat(dir, path, Vec::new()).ok()?;
        Some(target.to_string_lossy().into_owned())
    }
}

#[cfg(windows)]
mod system {
    use std::os::windows::fs::OpenOptionsExt;
    use std::path::PathBuf;

    use super::{Blocked, File, Found, Path, at, folded, fs, io, may_be_short_name, names_in};

    /// Windows `FILE_FLAG_OPEN_REPARSE_POINT`: a link is opened as itself.
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    pub(super) fn open_itself(path: &Path) -> io::Result<File> {
        File::options()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    }

    pub(super) fn find(
        root: &Path,
        above: &[&str],
        last: &str,
        between: &dyn Fn(),
    ) -> Result<Found, Blocked> {
        // A worktree that is gone does not make its files deleted ones.
        fs::symlink_metadata(root)?;
        if !leads_to(root, above, last)? {
            return Ok(Found::Gone);
        }
        let path = below(root, above).join(last);
        let looked_at = fs::symlink_metadata(&path);
        between();
        let found = match looked_at {
            Ok(meta) if meta.is_symlink() => Found::Link {
                target: fs::read_link(&path)?.to_string_lossy().into_owned(),
            },
            Ok(meta) if meta.is_dir() => Found::Directory {
                is_empty: fs::read_dir(&path).is_ok_and(|mut entries| entries.next().is_none()),
            },
            Ok(_) => match open_itself(&path) {
                Ok(file) => {
                    let meta = file.metadata()?;
                    if !meta.is_file() {
                        return Err(Blocked::NotAFile);
                    }
                    Found::File {
                        file,
                        bytes: meta.len(),
                    }
                }
                Err(error) => gone(error)?,
            },
            Err(error) => gone(error)?,
        };
        Ok(if leads_to(root, above, last)? {
            found
        } else {
            Found::Gone
        })
    }

    /// Whether `last`, below the directories `above`, can be there under its own
    /// name: no part is another file's short name. Fails with the first of the
    /// root and the directories that is a link.
    fn leads_to(root: &Path, above: &[&str], last: &str) -> Result<bool, Blocked> {
        for (depth, part) in above.iter().copied().chain([last]).enumerate() {
            let dir = below(root, &above[..depth]);
            match fs::symlink_metadata(&dir) {
                Ok(meta) if meta.is_symlink() => {
                    return Err(Blocked::BehindLink {
                        at: at(&above[..depth]),
                    });
                }
                Ok(_) => {}
                // Nothing is below it, however many parts follow.
                Err(error) => return gone(error).map(|_| false),
            }
            if may_be_short_name(part) {
                match names_in(&dir) {
                    Ok(names) if names.contains(&folded(part)) => {}
                    Ok(_) => return Ok(false),
                    Err(error) => return gone(error).map(|_| false),
                }
            }
        }
        Ok(true)
    }

    fn below(root: &Path, parts: &[&str]) -> PathBuf {
        let mut path = root.to_path_buf();
        path.extend(parts);
        path
    }

    /// `NotADirectory`: a file stands where a directory was looked for.
    fn gone(error: io::Error) -> Result<Found, Blocked> {
        match error.kind() {
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => Ok(Found::Gone),
            _ => Err(Blocked::Io(error)),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::mem::DropGuard;
    use std::path::PathBuf;

    use super::*;
    use crate::git::test_support::{link_dir, write_file};
    use crate::test_support::temp_dir;

    /// `<base>/tree` with a few files, and `<base>/out/secret.txt` beside it.
    fn tree(label: &str) -> (PathBuf, DropGuard<PathBuf, impl FnOnce(PathBuf)>) {
        let (base, guard) = temp_dir(label);
        write_file(&base, "tree/dir/a.txt", "inside\n");
        write_file(&base, "tree/--output=x", "dash\n");
        write_file(&base, "out/secret.txt", "outside\n");
        (base.join("tree").canonicalize().unwrap(), guard)
    }

    fn text(found: Result<Found, Blocked>) -> String {
        match found {
            Ok(Found::File { mut file, .. }) => {
                String::from_utf8(read_at_most(&mut file, 1000).unwrap().unwrap()).unwrap()
            }
            Ok(Found::Link { target }) => format!("link to {target}"),
            Ok(Found::Directory { is_empty: false }) => "directory".to_owned(),
            Ok(Found::Directory { is_empty: true }) => "empty directory".to_owned(),
            Ok(Found::Gone) => "gone".to_owned(),
            Err(Blocked::BehindLink { at }) => format!("behind {at}"),
            Err(blocked) => format!("{blocked:?}"),
        }
    }

    #[test]
    fn test_find_opens_what_is_inside_and_says_what_else_is_there() {
        let (root, _guard) = tree("inside-find");
        assert_eq!(text(find(&root, "dir/a.txt")), "inside\n");
        assert_eq!(text(find(&root, "--output=x")), "dash\n");
        assert_eq!(text(find(&root, "dir")), "directory");
        std::fs::create_dir(root.join("empty")).unwrap();
        assert_eq!(text(find(&root, "empty")), "empty directory");
        assert_eq!(text(find(&root, "dir/none.txt")), "gone");
        assert_eq!(text(find(&root, "none/a.txt")), "gone");
        assert_eq!(text(find(&root, "dir/a.txt/below")), "gone");
        std::fs::rename(&root, root.with_file_name("moved")).unwrap();
        assert!(
            matches!(find(&root, "dir/a.txt"), Err(Blocked::Io(_))),
            "a worktree that is gone does not make its files deleted ones"
        );
    }

    #[test]
    fn test_find_refuses_a_name_that_is_not_a_file_of_the_worktree() {
        let (root, _guard) = tree("inside-names");
        let absolute = root.join("dir/a.txt").display().to_string();
        for name in [
            "",
            ".",
            "..",
            "../out/secret.txt",
            "dir/../../out/secret.txt",
            "/etc/passwd",
            "dir//a.txt",
            "dir/a.txt/",
            ".git/config",
            "dir/.GIT/config",
            "a\0b",
            "a\u{FFFD}b",
            absolute.as_str(),
        ] {
            assert!(matches!(find(&root, name), Err(Blocked::Name)), "{name:?}");
        }
        #[cfg(windows)]
        for name in [
            "dir\\a.txt",
            "dir/a.txt:s",
            "C:/Windows/win.ini",
            "dir/a.txt.",
            "dir/a.txt ",
            "a*",
            "GIT~1/config",
        ] {
            assert!(matches!(find(&root, name), Err(Blocked::Name)), "{name:?}");
        }
        #[cfg(windows)]
        for name in ["NUL", "dir/CON.txt", "com1"] {
            assert_eq!(text(find(&root, name)), "gone", "{name}: no device answers");
        }
    }

    #[test]
    fn test_no_link_leads_out() {
        let (root, _guard) = tree("inside-links");
        let out = root.parent().unwrap().join("out");
        link_dir(&out, &root.join("away"));
        assert_eq!(
            std::fs::read_to_string(root.join("away/secret.txt")).unwrap(),
            "outside\n",
            "the control: the link does lead out"
        );
        assert_eq!(text(find(&root, "away/secret.txt")), "behind away");
        assert!(text(find(&root, "away")).starts_with("link to "));
        let mut known = Known::default();
        assert_eq!(
            link_above(&root, "away/secret.txt", &mut known).as_deref(),
            Some("away")
        );
        assert_eq!(link_above(&root, "dir/a.txt", &mut known), None);
        assert_eq!(
            link_above(&root, "away", &mut known),
            None,
            "the link itself is not behind one"
        );
        assert_eq!(
            link_above(&root, "away/nested/", &mut known).as_deref(),
            Some("away"),
            "a directory, as git names a repository in the worktree"
        );
        assert!(matches!(known.way(&root, "../out/a"), Way::NoName));
        #[cfg(windows)]
        for name in [r"\\host\share/x", "c:/x", "dir./x", r"away\x/y"] {
            assert!(matches!(known.way(&root, name), Way::NoName), "{name}");
        }
        #[cfg(windows)]
        assert_eq!(
            link_above(
                &root,
                &format!("{}/secret.txt", root.join("away").display()),
                &mut known
            ),
            None,
            "a name that is a path of its own is not looked at"
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(out.join("secret.txt"), root.join("dir/one")).unwrap();
            assert_eq!(
                text(find(&root, "dir/one")),
                format!("link to {}", out.join("secret.txt").display())
            );
        }
        let linked = root.with_file_name("linked");
        link_dir(&out, &linked);
        assert_eq!(text(find(&linked, "secret.txt")), "behind .");
        assert!(open_regular(&linked).is_err());
    }

    /// `long`'s short name on this volume is `short`; `None`, with the reason
    /// printed, when the volume makes none.
    #[cfg(windows)]
    fn has_short_name(root: &Path, long: &str, short: &str) -> Option<()> {
        let is_there = root.join(short).exists();
        if !is_there {
            println!("skipped: {long} has no short name {short} on this volume");
        }
        is_there.then_some(())
    }

    /// Windows opens `.env` by the name `ENV~1`, which a repository can hold as a
    /// file of its own.
    #[cfg(windows)]
    #[test]
    fn test_a_short_name_finds_nothing_and_a_name_with_a_tilde_finds_its_file() {
        let (root, _guard) = tree("inside-short");
        write_file(&root, ".env", "KEY=hunter2\n");
        write_file(&root, "my-secrets-dir/api.yaml", "token=hunter2\n");
        write_file(&root, "a~1.txt", "tilde\n");
        write_file(&root, "dir/b~1/c.txt", "below a tilde\n");
        link_dir(&root.join("dir"), &root.join("linked-directory"));

        let mut known = Known::default();
        for name in ["a~1.txt", "A~1.TXT", "dir/B~1/c.txt"] {
            assert!(text(find(&root, name)).contains("tilde\n"), "{name}");
            assert!(matches!(known.way(&root, name), Way::Open), "{name}");
        }
        for (long, name, behind) in [
            (".env", "ENV~1", None),
            (".env", "env~1", None),
            ("my-secrets-dir", "MY-SEC~1/api.yaml", None),
            ("linked-directory", "LINKED~1/a.txt", Some("LINKED~1")),
        ] {
            if has_short_name(&root, long, name).is_none() {
                continue;
            }
            assert_eq!(text(find(&root, name)), "gone", "{name}");
            assert!(
                matches!(known.way(&root, name), Way::ShortName { link } if link == behind),
                "{name}"
            );
            assert_eq!(link_above(&root, name, &mut known), None, "{name}");
        }
    }

    /// Each part that is looked at is kept with all before it, so a small index
    /// with one such name could take all memory.
    #[test]
    fn test_a_name_with_many_parts_costs_no_more_than_what_is_there() {
        let (root, _guard) = tree("inside-deep");
        let name = format!("dir/{}f", "a/".repeat(49_000));
        let mut known = Known::default();
        assert_eq!(link_above(&root, &name, &mut known), None);
        assert_eq!(
            known.links.len(),
            2,
            "`dir`, and the first that is not there"
        );
        assert_eq!(text(find(&root, &name)), "gone");
        let below_a_file = format!("dir/a.txt/{name}");
        assert_eq!(link_above(&root, &below_a_file, &mut known), None);
        assert_eq!(known.links.len(), 4);
    }

    /// The file is looked at, then its directory becomes a link to outside.
    #[test]
    fn test_a_directory_swapped_for_a_link_shows_nothing_from_outside() {
        let (root, _guard) = tree("inside-swap");
        let out = root.parent().unwrap().join("out");
        write_file(&out, "a.txt", "outside\n");
        let swap = || {
            std::fs::rename(root.join("dir"), root.join("was")).unwrap();
            link_dir(&out, &root.join("dir"));
        };
        let seen = text(find_after(&root, "dir/a.txt", &swap));
        assert!(
            ["inside\n", "behind dir"].contains(&seen.as_str()),
            "{seen}"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("dir/a.txt")).unwrap(),
            "outside\n",
            "the swap took place"
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_a_pipe_is_no_file_and_does_not_hold_the_reader() {
        let (root, _guard) = tree("inside-pipe");
        let made = std::process::Command::new("mkfifo")
            .arg(root.join("pipe"))
            .status()
            .unwrap();
        assert!(made.success());
        assert!(matches!(find(&root, "pipe"), Err(Blocked::NotAFile)));
        assert!(open_regular(&root.join("pipe")).is_err());
        // Elsewhere the temp directory's path may be too long for a socket.
        #[cfg(target_os = "linux")]
        {
            let _socket = std::os::unix::net::UnixListener::bind(root.join("socket")).unwrap();
            assert!(matches!(find(&root, "socket"), Err(Blocked::NotAFile)));
        }
    }

    #[test]
    fn test_read_at_most_reads_all_or_says_no() {
        let (root, _guard) = tree("inside-size");
        let open = || match find(&root, "dir/a.txt") {
            Ok(Found::File { file, bytes }) => (file, bytes),
            _ => panic!("a file"),
        };
        let (mut file, bytes) = open();
        assert_eq!(bytes, 7);
        assert_eq!(read_at_most(&mut file, 7).unwrap().unwrap(), b"inside\n");
        assert!(
            read_at_most(&mut open().0, 6).unwrap().is_none(),
            "a file that grew is not cut in silence"
        );
    }
}
