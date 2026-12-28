//! A path of a worktree, looked at and opened without following a link.
//!
//! The worktree is an agent's, and the names come from its repository or from
//! a client, so a name must not be able to lead out: not by `..`, not as an
//! absolute path, and not through a symbolic link or a junction, also when a
//! directory is swapped for one while it is looked at. [`Known::find`] is the only
//! way to open a file of a worktree for a reader.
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
//! The list is kept for the next name in that directory, and made again when the
//! directory was written to since.
//!
//! **A name of git's is bytes.** On Unix so is a name of the file system, and
//! each is looked at by its bytes. Windows has no name for bytes that are not
//! UTF-8; git makes one up there, so nothing of such a name is looked at.
//!
//! A path can have thousands of parts, each of them a directory that is there.
//! So whatever walks one is told when the read ends, and stops then.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Instant;

use system::Listings;

/// The most that [`Known`] keeps from one name to the next, in bytes.
const MAX_KNOWN: usize = 64 * 1024 * 1024;

/// What a directory takes in [`Known`], beside its name.
const KNOWN_DIR: usize = 256;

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
    /// The time of the read was over first.
    Late,
    /// It could not be looked at or opened.
    Io(io::Error),
}

impl From<io::Error> for Blocked {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// What was seen of the directories of one worktree, each looked at once.
///
/// It is kept as a tree, so that thousands of directories in one another take no
/// more than their own names do, and it is forgotten when it takes too much.
#[derive(Debug)]
pub(super) struct Known {
    /// The worktree's canonical root.
    root: PathBuf,
    until: Instant,
    /// The first one is the worktree itself.
    dirs: Vec<Dir>,
    /// How much `dirs` takes, in bytes.
    held: usize,
    /// The way that the last name took, up to its last directory, and what was
    /// passed on it. The names of an index are in order, and the next one mostly
    /// goes the same way.
    last: Vec<u8>,
    passed: Vec<Step>,
    /// For [`Self::find`].
    listings: Listings,
}

/// A path that a name of git's goes through.
#[derive(Debug, Default)]
struct Dir {
    stands: Stands,
    /// By their names, the places in [`Known::dirs`] of those in it.
    below: HashMap<Box<[u8]>, usize>,
    /// Its [`folded`] names that have a `~`, once they were asked for; `None` in
    /// it for a directory that could not be listed.
    tildes: Option<Option<HashSet<String>>>,
}

/// What stands at a path, as far as the way through it goes.
#[derive(Debug, Default, Clone, Copy)]
enum Stands {
    #[default]
    Directory,
    Link,
    /// Nothing, or what nothing can be below.
    Nothing,
}

/// A directory on the way of a name.
#[derive(Debug, Clone, Copy)]
struct Step {
    /// How much of the name leads to it.
    end: usize,
    /// Its place in [`Known::dirs`].
    dir: usize,
    /// Whether it, or one above it, was reached by a short name.
    is_short: bool,
}

/// How a name leads through the worktree: where git, or any other program that
/// follows links, comes to by it.
#[derive(Debug)]
pub(super) enum Way<'rel> {
    /// To what has that name.
    Open,
    /// Through this directory, which is a link.
    BehindLink(&'rel [u8]),
    /// To a file of another name, whose short name a part of it is, and perhaps
    /// through this link.
    ShortName { link: Option<&'rel [u8]> },
    /// Nobody knows where: this system has no such name as the last part of this
    /// path, which the name begins with.
    NoName(&'rel [u8]),
}

impl Known {
    /// Nothing is known yet of the worktree at `root`, and after `until` nothing
    /// more is looked at.
    ///
    /// `root` must be canonical ([`Path::canonicalize`]): on Windows that makes it
    /// verbatim (`\\?\C:\…`), and only a verbatim path has no device names (`NUL`,
    /// `CON.txt`).
    pub(super) fn of(root: PathBuf, until: Instant) -> Self {
        Self {
            root,
            until,
            dirs: vec![Dir::default()],
            held: 0,
            last: Vec::new(),
            passed: Vec::new(),
            listings: Listings::default(),
        }
    }

    /// Looks at `rel`, a path with `/` between its parts, below the worktree and
    /// opens it when it is a regular file. Each part is looked at now, whatever is
    /// known of it.
    ///
    /// U+FFFD in `rel` stands for bytes that were lost when a name was decoded, so
    /// the name could open another file, and is refused.
    pub(super) fn find(&mut self, rel: &str) -> Result<Found, Blocked> {
        if rel.contains(char::REPLACEMENT_CHARACTER) {
            return Err(Blocked::Name);
        }
        self.find_bytes(rel.as_bytes())
    }

    /// [`Self::find`], by the bytes that git has for the name.
    pub(super) fn find_bytes(&mut self, rel: &[u8]) -> Result<Found, Blocked> {
        self.find_after(rel, &|| {})
    }

    /// [`Self::find_bytes`], with `between` called once at the moment at which a
    /// swapped directory would matter most: see the two ways in the module's doc.
    fn find_after(&mut self, rel: &[u8], between: &dyn Fn()) -> Result<Found, Blocked> {
        let parts = rel.split(|&byte| byte == b'/').map(as_name);
        let mut above: Vec<Part<'_>> = parts.collect::<Option<_>>().ok_or(Blocked::Name)?;
        let last = above.pop().ok_or(Blocked::Name)?;
        let listings = &mut self.listings;
        system::find(&self.root, &above, last, self.until, listings, between)
    }

    /// The way to `rel`, found without following a link. It ends at the first
    /// part that is no directory, because nothing is below that.
    ///
    /// Fails only when the time of the read is over: `TimedOut`.
    pub(super) fn way<'rel>(&mut self, rel: &'rel [u8]) -> io::Result<Way<'rel>> {
        if self.held > MAX_KNOWN {
            *self = Self::of(std::mem::take(&mut self.root), self.until);
        }
        let shared = rel.iter().zip(&self.last).take_while(|(a, b)| a == b);
        let shared = shared.count();
        while let Some(step) = self.passed.last()
            && (step.end > shared || rel.get(step.end) != Some(&b'/'))
        {
            self.passed.pop();
        }
        let (mut start, mut above, mut is_short) =
            self.passed.last().map_or((0, 0, false), |step| {
                (step.end + 1, step.dir, step.is_short)
            });
        self.last.truncate(start);
        loop {
            let len = rel[start..].iter().position(|&byte| byte == b'/');
            let end = len.map_or(rel.len(), |len| start + len);
            let part = &rel[start..end];
            let is_directory = len.is_some();
            if has_no_name(part, is_directory) {
                return Ok(Way::NoName(&rel[..end]));
            }
            is_short |= self.is_short_name(above, &rel[..start], part)?;
            if !is_directory {
                break;
            }
            let dir = self.look_at(above, &rel[..end], part)?;
            match self.dirs[dir].stands {
                Stands::Directory => {}
                Stands::Link if is_short => {
                    return Ok(Way::ShortName {
                        link: Some(&rel[..end]),
                    });
                }
                Stands::Link => return Ok(Way::BehindLink(&rel[..end])),
                Stands::Nothing => match first_no_text(rel) {
                    Some(at) => return Ok(Way::NoName(at)),
                    None => break,
                },
            }
            self.last.extend_from_slice(&rel[start..=end]);
            self.passed.push(Step { end, dir, is_short });
            (start, above) = (end + 1, dir);
        }
        Ok(if is_short {
            Way::ShortName { link: None }
        } else {
            Way::Open
        })
    }

    /// The place in `dirs` of `path`, whose last part `part` is in the directory
    /// at `above`.
    fn look_at(&mut self, above: usize, path: &[u8], part: &[u8]) -> io::Result<usize> {
        if let Some(&dir) = self.dirs[above].below.get(part) {
            return Ok(dir);
        }
        in_time(self.until)?;
        let stands = match fs::symlink_metadata(below(&self.root, path)) {
            Ok(meta) if meta.is_symlink() => Stands::Link,
            Ok(meta) if meta.is_dir() => Stands::Directory,
            _ => Stands::Nothing,
        };
        let dir = self.dirs.len();
        self.dirs.push(Dir {
            stands,
            ..Dir::default()
        });
        self.dirs[above].below.insert(part.into(), dir);
        self.held += KNOWN_DIR + part.len();
        Ok(dir)
    }

    /// Whether `part` is only the short name of a file in the directory at
    /// `above`, whose path with a `/` behind it is `dir`.
    fn is_short_name(&mut self, above: usize, dir: &[u8], part: &[u8]) -> io::Result<bool> {
        let Some(part) = may_be_short_name(part) else {
            return Ok(false);
        };
        if self.dirs[above].tildes.is_none() {
            let dir = dir.strip_suffix(b"/").unwrap_or(dir);
            let listed = tildes_in(&below(&self.root, dir), self.until);
            let listed = match listed {
                Err(error) if error.kind() == io::ErrorKind::TimedOut => return Err(error),
                listed => listed.ok(),
            };
            let names = listed.iter().flatten();
            self.held += names
                .map(|name| name.len() + size_of::<String>())
                .sum::<usize>();
            self.dirs[above].tildes = Some(listed);
        }
        let listed = self.dirs[above].tildes.iter().flatten();
        Ok(listed
            .into_iter()
            .any(|names| !names.contains(&folded(part))))
    }

    /// How many paths are kept, beside the worktree itself.
    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.dirs.len() - 1
    }
}

/// The first directory above `rel` that is a link; `known` keeps what was
/// looked at. A name that [`Known::find`] refuses is not looked at, and has none; nor
/// has one that only a short name leads to. Fails as [`Known::way`] does.
pub(super) fn link_above<'rel>(
    rel: &'rel [u8],
    known: &mut Known,
) -> io::Result<Option<&'rel [u8]>> {
    Ok(match known.way(rel)? {
        Way::BehindLink(at) => Some(at),
        Way::Open | Way::ShortName { .. } | Way::NoName(_) => None,
    })
}

/// `TimedOut` once `until` is past.
pub(super) fn in_time(until: Instant) -> io::Result<()> {
    if Instant::now() >= until {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(())
}

/// The path of `rel` below the canonical `root`. By joining one text to the
/// other: on Windows a verbatim path that is joined with another path is taken
/// apart again for each part of that.
pub(super) fn below(root: &Path, rel: &[u8]) -> PathBuf {
    let mut path = root.as_os_str().to_owned();
    system::push(&mut path, rel);
    path.into()
}

/// Whether this system has no name `part`, or it is none of a single file.
/// The root joined with a name that is a path of its own (`\\host\share`) would
/// leave the worktree, and on Windows reach the network. The last part need only
/// be text there: git looks at no more than the file itself.
fn has_no_name(part: &[u8], is_directory: bool) -> bool {
    #[cfg(windows)]
    match str::from_utf8(part) {
        Err(_) => return true,
        Ok(part) if is_directory && !is_windows_name(part) => return true,
        Ok(_) => {}
    }
    is_directory && matches!(part, b"" | b"." | b"..")
}

/// The path to the first part of `rel` that is no text, where names are text.
fn first_no_text(rel: &[u8]) -> Option<&[u8]> {
    let error = cfg!(windows).then(|| str::from_utf8(rel).err()).flatten()?;
    let at = error.valid_up_to();
    let len = rel[at..].iter().position(|&byte| byte == b'/');
    Some(len.map_or(rel, |len| &rel[..at + len]))
}

/// `name` as text, when it could be the short name of a file with another one.
fn may_be_short_name(name: &[u8]) -> Option<&str> {
    if cfg!(windows) && name.contains(&b'~') {
        str::from_utf8(name).ok()
    } else {
        None
    }
}

/// The [`folded`] names in `dir` that have a `~`.
fn tildes_in(dir: &Path, until: Instant) -> io::Result<HashSet<String>> {
    let mut names = HashSet::new();
    for entry in fs::read_dir(dir)? {
        in_time(until)?;
        let name = entry?.file_name();
        let name = name.to_string_lossy();
        if name.contains('~') {
            names.insert(folded(&name));
        }
    }
    Ok(names)
}

/// `name` as Windows compares it: without case, one character for one.
pub(super) fn folded(name: &str) -> String {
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

/// One part of a path as this system has it.
#[cfg(unix)]
pub(super) type Part<'a> = &'a [u8];
#[cfg(windows)]
pub(super) type Part<'a> = &'a str;

/// `part` as one part of a file's path in a worktree, if it can be one.
pub(super) fn as_name(part: &[u8]) -> Option<Part<'_>> {
    if matches!(part, b"" | b"." | b"..") || part.eq_ignore_ascii_case(b".git") || part.contains(&0)
    {
        return None;
    }
    #[cfg(unix)]
    return Some(part);
    #[cfg(windows)]
    str::from_utf8(part)
        .ok()
        .filter(|part| is_windows_name(part))
}

/// Whether `part` can be a file's own name on Windows: `a.txt:s` is another
/// stream, `C:` another drive, and a dot or a space at the end is dropped.
/// `git~1`, which is mostly the short name of `.git`, git refuses as well.
/// Whether another part with a `~` is a file's own name, only the listing of
/// its directory says ([`may_be_short_name`]).
#[cfg(windows)]
fn is_windows_name(part: &str) -> bool {
    !part.contains(|c: char| c.is_control() || r#"\:*?"<>|"#.contains(c))
        && !part.ends_with(['.', ' '])
        && !part.eq_ignore_ascii_case("git~1")
}

/// The path of the first `parts` for a message: `.` for the worktree itself.
fn at(parts: &[Part<'_>]) -> String {
    if parts.is_empty() {
        return ".".to_owned();
    }
    #[cfg(unix)]
    let parts = parts.iter().map(|part| String::from_utf8_lossy(part));
    #[cfg(windows)]
    let parts = parts.iter().copied();
    parts.collect::<Vec<_>>().join("/")
}

/// Whether the time of the read is over, for a walk.
fn walks_on(until: Instant) -> Result<(), Blocked> {
    in_time(until).map_err(|_| Blocked::Late)
}

#[cfg(unix)]
mod system {
    use std::ffi::{OsStr, OsString};
    use std::os::fd::{AsFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    use rustix::fs::{CWD, Dir, Mode, OFlags, openat, readlinkat};
    use rustix::io::Errno;

    use super::{Blocked, File, Found, Instant, Part, Path, at, io, walks_on};

    /// Nothing: no file has a second name here that a listing would tell.
    #[derive(Debug, Default)]
    pub(super) struct Listings {}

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

    /// Puts `rel` behind the path `to`.
    pub(super) fn push(to: &mut OsString, rel: &[u8]) {
        to.push("/");
        to.push(OsStr::from_bytes(rel));
    }

    pub(super) fn find(
        root: &Path,
        above: &[Part<'_>],
        last: Part<'_>,
        until: Instant,
        _: &mut Listings,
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
            walks_on(until)?;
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

    fn last_part(dir: &OwnedFd, last: Part<'_>) -> Result<Found, Blocked> {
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
    use std::collections::{HashMap, HashSet};
    use std::ffi::{OsStr, OsString};
    use std::os::windows::fs::OpenOptionsExt;
    use std::path::PathBuf;
    use std::time::SystemTime;

    use super::{
        Blocked, File, Found, Instant, MAX_KNOWN, Part, Path, at, folded, fs, io,
        may_be_short_name, tildes_in, walks_on,
    };

    /// By its path, what [`tildes_in`] said of each directory that a name with a
    /// `~` led to, and when the directory was last written to before that.
    #[derive(Debug, Default)]
    pub(super) struct Listings {
        of: HashMap<OsString, (SystemTime, HashSet<String>)>,
        /// How much `of` takes, in bytes.
        held: usize,
        /// How many listings were made.
        #[cfg(test)]
        pub(super) made: usize,
    }

    impl Listings {
        /// Whether the directory `dir`, which was last `written` to then, lists
        /// `name`. Thousands of names can lead to one directory with thousands of
        /// files, so it is not listed for each.
        fn has(
            &mut self,
            dir: &OsStr,
            written: SystemTime,
            name: &str,
            until: Instant,
        ) -> io::Result<bool> {
            if let Some((then, names)) = self.of.get(dir)
                && *then == written
            {
                return Ok(names.contains(&folded(name)));
            }
            let names = tildes_in(Path::new(dir), until)?;
            #[cfg(test)]
            {
                self.made += 1;
            }
            let is_there = names.contains(&folded(name));
            if self.held > MAX_KNOWN {
                self.of.clear();
                self.held = 0;
            }
            let sizes = names.iter().map(|name| name.len() + size_of::<String>());
            self.held += dir.len() + sizes.sum::<usize>();
            self.of.insert(dir.to_owned(), (written, names));
            Ok(is_there)
        }
    }

    /// Windows `FILE_FLAG_OPEN_REPARSE_POINT`: a link is opened as itself.
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    pub(super) fn open_itself(path: &Path) -> io::Result<File> {
        File::options()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    }

    /// Puts `rel` behind the verbatim path `to`, in which only a `\` separates.
    pub(super) fn push(to: &mut OsString, rel: &[u8]) {
        // The root of a drive ends with one.
        if !to.as_encoded_bytes().ends_with(b"\\") {
            to.push("\\");
        }
        // A name that is not text was refused before.
        to.push(String::from_utf8_lossy(rel).replace('/', "\\"));
    }

    pub(super) fn find(
        root: &Path,
        above: &[Part<'_>],
        last: Part<'_>,
        until: Instant,
        listings: &mut Listings,
        between: &dyn Fn(),
    ) -> Result<Found, Blocked> {
        // A worktree that is gone does not make its files deleted ones.
        fs::symlink_metadata(root)?;
        let Some(path) = leads_to(root, above, last, until, listings)? else {
            return Ok(Found::Gone);
        };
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
        let still_there = leads_to(root, above, last, until, listings)?;
        Ok(still_there.map_or(Found::Gone, |_| found))
    }

    /// The path of `last`, below the directories `above`, if it can be there
    /// under its own name: no part is another file's short name. Fails with the
    /// first of the root and the directories that is a link.
    fn leads_to(
        root: &Path,
        above: &[Part<'_>],
        last: Part<'_>,
        until: Instant,
        listings: &mut Listings,
    ) -> Result<Option<PathBuf>, Blocked> {
        let mut path = root.as_os_str().to_owned();
        for (depth, part) in above.iter().copied().chain([last]).enumerate() {
            walks_on(until)?;
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_symlink() => {
                    return Err(Blocked::BehindLink {
                        at: at(&above[..depth]),
                    });
                }
                Ok(meta) => meta,
                // Nothing is below it, however many parts follow.
                Err(error) => return gone(error).map(|_| None),
            };
            if may_be_short_name(part.as_bytes()).is_some() {
                match listings.has(&path, meta.modified()?, part, until) {
                    Ok(true) => {}
                    Ok(false) => return Ok(None),
                    Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                        return Err(Blocked::Late);
                    }
                    Err(error) => return gone(error).map(|_| None),
                }
            }
            push(&mut path, part.as_bytes());
        }
        Ok(Some(path.into()))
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
    use std::time::Duration;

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

    fn soon() -> Instant {
        Instant::now() + Duration::from_mins(1)
    }

    /// [`Known::find`], with time enough and nothing known.
    fn seen(root: &Path, rel: &str) -> Result<Found, Blocked> {
        Known::of(root.to_owned(), soon()).find(rel)
    }

    /// [`super::link_above`], as text.
    fn link_above(rel: &str, known: &mut Known) -> Option<String> {
        let at = super::link_above(rel.as_bytes(), known).unwrap();
        at.map(|at| String::from_utf8(at.to_vec()).unwrap())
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
        assert_eq!(text(seen(&root, "dir/a.txt")), "inside\n");
        assert_eq!(text(seen(&root, "--output=x")), "dash\n");
        assert_eq!(text(seen(&root, "dir")), "directory");
        std::fs::create_dir(root.join("empty")).unwrap();
        assert_eq!(text(seen(&root, "empty")), "empty directory");
        assert_eq!(text(seen(&root, "dir/none.txt")), "gone");
        assert_eq!(text(seen(&root, "none/a.txt")), "gone");
        assert_eq!(text(seen(&root, "dir/a.txt/below")), "gone");
        std::fs::rename(&root, root.with_file_name("moved")).unwrap();
        assert!(
            matches!(seen(&root, "dir/a.txt"), Err(Blocked::Io(_))),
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
            assert!(matches!(seen(&root, name), Err(Blocked::Name)), "{name:?}");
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
            assert!(matches!(seen(&root, name), Err(Blocked::Name)), "{name:?}");
        }
        #[cfg(windows)]
        for name in ["NUL", "dir/CON.txt", "com1"] {
            assert_eq!(text(seen(&root, name)), "gone", "{name}: no device answers");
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
        assert_eq!(text(seen(&root, "away/secret.txt")), "behind away");
        assert!(text(seen(&root, "away")).starts_with("link to "));
        let mut known = Known::of(root.clone(), soon());
        assert_eq!(
            link_above("away/secret.txt", &mut known).as_deref(),
            Some("away")
        );
        assert_eq!(link_above("dir/a.txt", &mut known), None);
        assert_eq!(
            link_above("away", &mut known),
            None,
            "the link itself is not behind one"
        );
        assert_eq!(
            link_above("away/nested/", &mut known).as_deref(),
            Some("away"),
            "a directory, as git names a repository in the worktree"
        );
        assert!(matches!(
            known.way(b"../out/a").unwrap(),
            Way::NoName(b"..")
        ));
        #[cfg(windows)]
        for name in [r"\\host\share/x", "c:/x", "dir./x", r"away\x/y"] {
            assert!(
                matches!(known.way(name.as_bytes()).unwrap(), Way::NoName(_)),
                "{name}"
            );
        }
        #[cfg(windows)]
        assert_eq!(
            link_above(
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
                text(seen(&root, "dir/one")),
                format!("link to {}", out.join("secret.txt").display())
            );
        }
        let linked = root.with_file_name("linked");
        link_dir(&out, &linked);
        assert_eq!(text(seen(&linked, "secret.txt")), "behind .");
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

        let mut known = Known::of(root.clone(), soon());
        for name in ["a~1.txt", "A~1.TXT", "dir/B~1/c.txt"] {
            assert!(text(seen(&root, name)).contains("tilde\n"), "{name}");
            assert!(
                matches!(known.way(name.as_bytes()).unwrap(), Way::Open),
                "{name}"
            );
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
            assert_eq!(text(seen(&root, name)), "gone", "{name}");
            assert!(
                matches!(
                    known.way(name.as_bytes()).unwrap(),
                    Way::ShortName { link } if link == behind.map(str::as_bytes)
                ),
                "{name}"
            );
            assert_eq!(link_above(name, &mut known), None, "{name}");
        }
    }

    /// Every look at a name with a `~` needs the list of its directory, which can
    /// have thousands of files, and as many such names.
    #[cfg(windows)]
    #[test]
    fn test_a_directory_is_listed_once_for_all_its_names_with_a_tilde() {
        let (root, _guard) = tree("inside-tildes");
        let names: Vec<String> = (0..50).map(|name| format!("dir/{name}~")).collect();
        for name in &names {
            write_file(&root, name, "tilde\n");
        }
        let mut known = Known::of(root.clone(), soon());
        for name in &names {
            assert_eq!(text(known.find(name)), "tilde\n");
        }
        assert_eq!(known.listings.made, 1);
        // What came and went since is seen.
        assert_eq!(text(known.find("dir/new~")), "gone");
        write_file(&root, "dir/new~", "tilde\n");
        std::fs::remove_file(root.join(&names[0])).unwrap();
        assert_eq!(text(known.find("dir/new~")), "tilde\n");
        assert_eq!(text(known.find(&names[0])), "gone");
        assert_eq!(known.listings.made, 2);
    }

    /// A small index can have names with thousands of parts, so no more is looked
    /// at and kept than is there.
    #[test]
    fn test_a_name_with_many_parts_costs_no_more_than_what_is_there() {
        let (root, _guard) = tree("inside-deep");
        let name = format!("dir/{}f", "a/".repeat(49_000));
        let mut known = Known::of(root.clone(), soon());
        assert_eq!(link_above(&name, &mut known), None);
        assert_eq!(known.len(), 2, "`dir`, and the first that is not there");
        assert_eq!(text(seen(&root, &name)), "gone");
        let below_a_file = format!("dir/a.txt/{name}");
        assert_eq!(link_above(&below_a_file, &mut known), None);
        assert_eq!(known.len(), 3, "and the first that is no directory");
        // What was seen is not looked at again, wherever a name leaves the last.
        for name in ["dir/a.txt", "dir/a/b", "dirt", "dir", "dir/a.txt/b"] {
            assert_eq!(link_above(name, &mut known), None);
        }
        assert_eq!(known.len(), 3);
    }

    /// The folders of a repository can be thousands deep, and ten thousand names
    /// of an index can lead through all of them.
    #[test]
    fn test_ten_thousand_names_in_the_deepest_folder_are_soon_looked_at() {
        let (root, _guard) = tree("inside-deeper");
        // Linux takes no path of more than 4,096 bytes, and Windows takes long to
        // make one as deep.
        let depth = match std::env::consts::OS {
            "linux" => 1900,
            "windows" => 1000,
            _ => 400,
        };
        let deep = "a/".repeat(depth);
        std::fs::create_dir_all(below(&root, deep.as_bytes())).unwrap();
        let start = Instant::now();
        let mut known = Known::of(root.clone(), soon());
        for name in 0..10_000 {
            // Every other one takes a way of its own.
            let name = format!("{}{name}", &deep[..deep.len() - 2 * (name % 2)]);
            assert_eq!(link_above(&name, &mut known), None);
        }
        assert_eq!(known.len(), depth);
        assert!(known.held < 1024 * 1024, "{}", known.held);
        println!("10,000 names of {depth} parts: {:?}", start.elapsed());
        assert!(start.elapsed() < Duration::from_secs(10));

        let start = Instant::now();
        assert_eq!(text(seen(&root, &format!("{deep}none"))), "gone");
        println!("one find: {:?}", start.elapsed());
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn test_what_is_known_is_forgotten_when_it_is_too_much() {
        let (root, _guard) = tree("inside-forget");
        let mut known = Known::of(root, soon());
        for name in 0..100 {
            assert_eq!(link_above(&format!("{name}/a"), &mut known), None);
        }
        assert_eq!(known.len(), 100);
        assert!(known.held > 100 * KNOWN_DIR);
        known.held = MAX_KNOWN + 1;
        assert_eq!(link_above("dir/a.txt", &mut known), None);
        assert_eq!(known.len(), 1);
    }

    /// A walk stops when the read ends, and what it says then is no answer.
    #[test]
    fn test_nothing_is_looked_at_after_the_end() {
        let (root, _guard) = tree("inside-late");
        let late = |rel| Known::of(root.clone(), Instant::now()).find(rel);
        assert!(matches!(late("dir/a.txt"), Err(Blocked::Late)));
        assert!(matches!(late("none/a.txt"), Err(Blocked::Late)));
        let mut known = Known::of(root.clone(), Instant::now());
        let error = known.way(b"dir/a.txt").unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    }

    /// Git's names are bytes, and so are those of the file system.
    #[cfg(target_os = "linux")]
    #[test]
    fn test_a_name_that_is_not_utf8_is_looked_at_by_its_bytes() {
        use std::os::unix::ffi::OsStrExt;
        let (root, _guard) = tree("inside-bytes");
        let at = |rel: &[u8]| root.join(std::ffi::OsStr::from_bytes(rel));
        std::fs::create_dir(at(b"d\xff")).unwrap();
        std::fs::write(at(b"d\xff/f"), "bytes\n").unwrap();
        link_dir(&root.join("dir"), &at(b"l\xff"));
        let see = |rel| text(Known::of(root.clone(), soon()).find_bytes(rel));
        assert_eq!(see(b"d\xff/f"), "bytes\n");
        assert_eq!(see(b"d\xfe/f"), "gone");
        assert_eq!(see(b"l\xff/a.txt"), "behind l\u{FFFD}");
        let mut known = Known::of(root.clone(), soon());
        assert!(matches!(known.way(b"d\xff/f").unwrap(), Way::Open));
        assert!(matches!(
            known.way(b"l\xff/a.txt").unwrap(),
            Way::BehindLink(b"l\xff")
        ));
    }

    /// Windows has no name for them, and is not asked for one.
    #[cfg(windows)]
    #[test]
    fn test_a_name_that_is_not_utf8_is_not_looked_at() {
        let (root, _guard) = tree("inside-bytes");
        write_file(&root, "d\u{ff}/f", "another\n");
        let mut known = Known::of(root, soon());
        for (name, at) in [
            (&b"d\xff/f"[..], &b"d\xff"[..]),
            (b"dir/k\xff", b"dir/k\xff"),
            (b"none/d/k\xff/f", b"none/d/k\xff"),
        ] {
            assert!(matches!(known.way(name).unwrap(), Way::NoName(no) if no == at));
            assert!(matches!(known.find_bytes(name), Err(Blocked::Name)));
        }
        assert_eq!(known.len(), 2, "`dir` and `none`");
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
        let mut known = Known::of(root.clone(), soon());
        let seen = text(known.find_after(b"dir/a.txt", &swap));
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
        assert!(matches!(seen(&root, "pipe"), Err(Blocked::NotAFile)));
        assert!(open_regular(&root.join("pipe")).is_err());
        // Elsewhere the temp directory's path may be too long for a socket.
        #[cfg(target_os = "linux")]
        {
            let _socket = std::os::unix::net::UnixListener::bind(root.join("socket")).unwrap();
            assert!(matches!(seen(&root, "socket"), Err(Blocked::NotAFile)));
        }
    }

    #[test]
    fn test_read_at_most_reads_all_or_says_no() {
        let (root, _guard) = tree("inside-size");
        let open = || match seen(&root, "dir/a.txt") {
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
