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

use std::collections::HashMap;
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
    /// A directory.
    Directory,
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

/// The first directory above `rel` that is a link; `known` keeps what was
/// looked at. A name that [`find`] refuses is not looked at, and has none.
pub(super) fn link_above(
    root: &Path,
    rel: &str,
    known: &mut HashMap<String, bool>,
) -> Option<String> {
    // `root.join` of a name that is a path of its own (`\\host\share`) would
    // leave the worktree, and on Windows reach the network.
    if !rel.split('/').all(is_name) {
        return None;
    }
    rel.match_indices('/').find_map(|(end, _)| {
        let above = &rel[..end];
        let is_link = known.get(above).copied().unwrap_or_else(|| {
            let is_link = is_link(&root.join(above));
            known.insert(above.to_owned(), is_link);
            is_link
        });
        is_link.then(|| above.to_owned())
    })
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

fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink())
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

/// Whether Windows opens `part` as the file of that very name: `a.txt:s` is
/// another stream, `C:` another drive, a dot or a space at the end is dropped,
/// and `git~1` is the short name that `.git` has there.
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

    use rustix::fs::{CWD, Mode, OFlags, openat, readlinkat};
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
            Ok(Found::Directory)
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

    use super::{Blocked, File, Found, Path, at, fs, io, is_link};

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
        no_link(root, above)?;
        // A worktree that is gone does not make its files deleted ones.
        fs::symlink_metadata(root)?;
        let path = below(root, above).join(last);
        let looked_at = fs::symlink_metadata(&path);
        between();
        let found = match looked_at {
            Ok(meta) if meta.is_symlink() => Found::Link {
                target: fs::read_link(&path)?.to_string_lossy().into_owned(),
            },
            Ok(meta) if meta.is_dir() => Found::Directory,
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
        no_link(root, above)?;
        Ok(found)
    }

    /// Fails with the first of the root and the directories `above` that is a link.
    fn no_link(root: &Path, above: &[&str]) -> Result<(), Blocked> {
        match (0..=above.len()).find(|&depth| is_link(&below(root, &above[..depth]))) {
            Some(depth) => Err(Blocked::BehindLink {
                at: at(&above[..depth]),
            }),
            None => Ok(()),
        }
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
            Ok(Found::Directory) => "directory".to_owned(),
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
        let mut known = HashMap::new();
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
