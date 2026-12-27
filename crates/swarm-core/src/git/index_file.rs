//! What must be known of a worktree's index before git loads it, read from the
//! index file: which other file it is a part of, the names in it, that none of
//! them is a file outside the worktree, which of its entries are submodules, and
//! where its list of trees is.
//!
//! Git can be asked (`git rev-parse --shared-index-path`), but it loads the
//! index to answer, and loading one can start a program that the repository
//! names: a sparse index that is loaded in full needs trees, and in a partial
//! clone a missing tree is fetched. So the file is read here, as `git help
//! gitformat-index` describes it: past the entries to the extensions, one of
//! which (`link`) names the shared part of a split index.
//!
//! Git refuses to add a name such as `../a` to an index, but takes it from an
//! index that it loads, and then reads that file. A name such as `//host/a`
//! makes it contact another machine on Windows. So one such name is an error, and
//! on Windows so is one with a `\`, which separates directories there without
//! git's knowing it. A name that git writes another way (`d//a` is `d/a`) is one
//! too: git does not find such an entry when it is told to take it out.
//!
//! The list of trees (`TREE`) says which directories are as a tree of the
//! repository has them. Git believes it and does not look at their entries, so
//! an agent that writes one could hide a change: the copy that git reads goes
//! without it.
//!
//! The file may be an agent's work. Every length is checked against what is
//! left of the file, no more of it than one path is kept in memory, and
//! whatever does not parse is an error. The checksum at the end is not looked
//! at, as git does not look at it when it loads an index.

use std::collections::HashSet;
use std::io::{self, BufRead, Read, Take};
use std::ops::Range;
use std::path::is_separator;

/// The part of an entry before the object id: ten numbers of 32 bits.
const STAT: usize = 40;

/// The longest object id, that of SHA-256.
const MAX_OID: usize = 32;

/// The flag of an entry that says that git takes it for unchanged and does not
/// look at what stands there ("assume valid").
pub(super) const ASSUME_VALID: u16 = 0x8000;

/// The flag of an entry that says that 16 more flags follow.
const EXTENDED: u16 = 0x4000;

/// The one of the 16 further flags that says that the entry's file is not meant
/// to be on the disk ("skip worktree").
const SKIP_WORKTREE: u16 = 0x4000;

/// The bits of an entry's flags that hold the length of its path, and the
/// value that they hold when it is that long or longer.
const PATH_LEN: u16 = 0x0FFF;

/// The bits of an entry's flags that say which side of a merge it is.
const STAGE: u16 = 0x3000;

/// The bits of an entry's mode that say what it is, and what they are for a
/// submodule and for a folder of a sparse index.
const KIND: u32 = 0o170_000;
const SUBMODULE: u32 = 0o160_000;
const SPARSE_FOLDER: u32 = 0o040_000;

/// The most that the paths which [`submodules`] gives may take together. In
/// version 4 a short entry can stand for a long path.
const MAX_NAMED: usize = 16 * 1024 * 1024;

/// The most that all paths of an index may take together, as much as the largest
/// index that is copied has room for. In version 4 a file of a few megabytes can
/// stand for more, and git keeps each path in full.
const MAX_PATHS: usize = 512 * 1024 * 1024;

/// The longest path that is taken. No system opens a longer one: the most is
/// Windows' 32,767 UTF-16 units, each of up to three bytes here.
const MAX_PATH: usize = 3 * 32_767;

/// What an index file says beside its entries.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Extensions {
    /// The name, in hexadecimal digits, of its shared part; `None` when it is whole.
    pub(super) shared: Option<String>,
    /// Where its list of trees is, from the first byte of its signature.
    pub(super) trees: Option<Range<u64>>,
}

/// What an entry says beside its path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Entry {
    mode: u32,
    pub(super) flags: u16,
    /// Whether its file is not meant to be on the disk ("skip worktree").
    pub(super) is_skipped: bool,
    /// Where in the file its flags are: two bytes, the higher one first.
    pub(super) flags_at: u64,
}

/// What of an index has to be looked at apart from git.
#[derive(Debug, Default)]
pub(super) struct Listed {
    /// Every entry that is a submodule, with its path.
    pub(super) submodules: Vec<(Vec<u8>, Entry)>,
    /// The other entries that have [`ASSUME_VALID`].
    pub(super) assumed: Vec<Entry>,
    /// The other paths that have a line feed, which a list of lines cannot name.
    pub(super) with_line_feed: Vec<Vec<u8>>,
}

/// The submodules of the index `file`, for which all is as for
/// [`read_through`]. It is an error too when it does not hold every entry
/// itself: when it is split, or has one entry for a whole folder. And when its
/// entries are not in order, because git then does not find one by its path.
pub(super) fn submodules(file: impl BufRead, bytes: u64, oid_len: usize) -> io::Result<Listed> {
    let mut listed = Listed::default();
    let mut room = MAX_NAMED;
    let mut before = (Vec::new(), 0);
    let read = read_through(file, bytes, oid_len, |path, entry| {
        let stage = entry.flags & STAGE;
        if (path, stage) <= (before.0.as_slice(), before.1) {
            return Err(malformed("its entries are not in order"));
        }
        path.clone_into(&mut before.0);
        before.1 = stage;
        let kind = entry.mode & KIND;
        if kind == SPARSE_FOLDER {
            return Err(malformed("it has one entry for a whole folder"));
        }
        if kind != SUBMODULE && entry.flags & ASSUME_VALID != 0 {
            listed.assumed.push(entry);
        }
        if kind != SUBMODULE && !path.contains(&b'\n') {
            return Ok(());
        }
        room = room
            .checked_sub(path.len())
            .ok_or_else(|| malformed("it has too many submodules"))?;
        if kind == SUBMODULE {
            listed.submodules.push((path.to_vec(), entry));
        } else {
            listed.with_line_feed.push(path.to_vec());
        }
        Ok(())
    })?;
    match read.shared {
        None => Ok(listed),
        Some(_) => Err(malformed("it is a part of another one")),
    }
}

/// Whether the index `file` has an entry with one of `names`; all is as for
/// [`read_through`].
pub(super) fn has_one_of(
    file: impl BufRead,
    bytes: u64,
    oid_len: usize,
    names: &HashSet<&[u8]>,
) -> io::Result<bool> {
    let mut has_one = false;
    read_through(file, bytes, oid_len, |path, _| {
        has_one |= names.contains(path);
        Ok(())
    })?;
    Ok(has_one)
}

/// Reads the index `file`, which is `bytes` long, and gives every entry in it to
/// `each`. It is an error when the file is no index, or when an entry's name is
/// a [`wrong_name`]. In a split index an entry that replaces one of the shared
/// part has no name of its own, and comes with an empty one.
///
/// `oid_len` is the length of an object id in the repository: 20 bytes, or 32
/// with SHA-256.
pub(super) fn read_through(
    file: impl BufRead,
    bytes: u64,
    oid_len: usize,
    mut each: impl FnMut(&[u8], Entry) -> io::Result<()>,
) -> io::Result<Extensions> {
    // The checksum is as long as an object id.
    let content = bytes
        .checked_sub(oid_len as u64)
        .ok_or_else(|| malformed("it is too short"))?;
    let index = &mut file.take(content);
    if array(index)? != *b"DIRC" {
        return Err(malformed("it does not start like one"));
    }
    let version = number(index)?;
    if !matches!(version, 2..=4) {
        return Err(malformed("its version is not known"));
    }
    let mut path = Vec::new();
    let mut room = MAX_PATHS;
    let mut is_nameless = false;
    for _ in 0..number(index)? {
        let entry = pass_entry(index, content, version, oid_len, &mut path)?;
        room = room
            .checked_sub(path.len())
            .ok_or_else(|| malformed("its paths are too long together"))?;
        is_nameless |= path.is_empty();
        each(&path, entry)?;
    }

    let (mut shared, mut trees) = (None, None);
    while index.limit() > 0 {
        let start = content - index.limit();
        let signature: [u8; 4] = array(index)?;
        let size = u64::from(number(index)?);
        match &signature {
            b"link" if shared.is_none() => {
                let mut oid = [0; MAX_OID];
                let oid = &mut oid[..oid_len];
                let rest = size
                    .checked_sub(oid_len as u64)
                    .ok_or_else(|| malformed("the name of its shared part is cut short"))?;
                index.read_exact(oid)?;
                skip(index, rest)?;
                shared = Some(hexadecimal(oid));
            }
            b"TREE" if trees.is_none() => {
                skip(index, size)?;
                trees = Some(start..content - index.limit());
            }
            b"TREE" => return Err(malformed("it has two lists of trees")),
            // A capital letter says that it may be passed over. `sdir` only says
            // that the index is sparse.
            b"sdir" | [b'A'..=b'Z', ..] => skip(index, size)?,
            _ => return Err(malformed("it has an extension that is not known")),
        }
    }
    // An id of zeros names no file: the index is split and has all entries.
    let shared = shared.filter(|name| name.bytes().any(|digit| digit != b'0'));
    // One that replaces an entry of the shared part has its name there.
    if is_nameless && shared.is_none() {
        return Err(malformed("an entry has no name"));
    }
    Ok(Extensions { shared, trees })
}

/// Passes over one entry of an index whose checksum starts at `content`. `path`
/// is that of the entry before it, with a part of which the path starts in
/// version 4, and becomes that of this one.
fn pass_entry(
    index: &mut Take<impl BufRead>,
    content: u64,
    version: u32,
    oid_len: usize,
    path: &mut Vec<u8>,
) -> io::Result<Entry> {
    let mut stat = [0; STAT + MAX_OID];
    index.read_exact(&mut stat[..STAT + oid_len])?;
    // The times are four numbers, then come the device, the inode and the mode.
    let mode = u32::from_be_bytes([stat[24], stat[25], stat[26], stat[27]]);
    let flags_at = content - index.limit();
    let flags = u16::from_be_bytes(array(index)?);
    let mut size = STAT + oid_len + 2;
    let mut more = 0;
    if flags & EXTENDED != 0 {
        if version == 2 {
            return Err(malformed("an entry has flags of a later version"));
        }
        more = u16::from_be_bytes(array(index)?);
        size += 2;
    }
    let kept = if version == 4 {
        usize::try_from(offset(index)?)
            .ok()
            .and_then(|taken| path.len().checked_sub(taken))
            .ok_or_else(|| malformed("a path takes more from the one before than that has"))?
    } else {
        0
    };
    path.truncate(kept);
    // One more for the NUL that ends it.
    let most = (MAX_PATH + 1 - kept) as u64;
    index.take(most).read_until(0, path)?;
    if path.pop_if(|last| *last == 0).is_none() {
        return Err(malformed("a path does not end, or is too long"));
    }
    if path.len().min(PATH_LEN.into()) != usize::from(flags & PATH_LEN) {
        return Err(malformed("a path is not as long as its entry says"));
    }
    // An entry without a name is judged in [`read_through`].
    let is_folder = mode & KIND == SPARSE_FOLDER;
    if !path.is_empty()
        && let Some(why) = wrong_name(path, kept, is_folder)
    {
        return Err(malformed(why));
    }
    if version < 4 {
        // One to eight NULs make the size a multiple of eight; the first one
        // ended the path.
        size += path.len() + 1;
        skip(index, (size.next_multiple_of(8) - size) as u64)?;
    }
    Ok(Entry {
        mode,
        flags,
        is_skipped: more & SKIP_WORKTREE != 0,
        flags_at,
    })
}

/// Why git must not be given an entry of the name `path`, or have a commit with
/// one compared: [`leads_out`], or git writes the name another way, because it
/// has an empty part or a part `.`. The name of a folder may end in one `/`.
///
/// Its first `kept` bytes are from a path that is not wrong.
pub(super) fn wrong_name(path: &[u8], kept: usize, is_folder: bool) -> Option<&'static str> {
    if leads_out(path, kept) {
        return Some("an entry's name leads out of the worktree");
    }
    let mut parts = parts_after(path, kept).peekable();
    while let Some(part) = parts.next() {
        let ends_a_folder = is_folder && part.is_empty() && parts.peek().is_none();
        if matches!(part, b"" | b".") && !ends_a_folder {
            return Some("an entry's name has an empty part or a part `.`");
        }
    }
    None
}

/// Whether `path` can be a file outside the worktree: it has a part `..`, or it
/// is absolute, or on Windows starts with a drive or has a `\`, before which a
/// link could stand.
fn leads_out(path: &[u8], kept: usize) -> bool {
    path.first().is_some_and(separates)
        || (cfg!(windows) && (starts_with_drive(path) || path[kept..].contains(&b'\\')))
        || parts_after(path, kept).any(|part| part == b"..")
}

/// The parts of `path` that are not wholly in its first `kept` bytes, with the
/// one that these end in. Of that one no more than its last three bytes before
/// `kept` are there, which are enough to say that it is neither `.` nor `..`. So
/// a long path that many entries share is not read once for each of them.
fn parts_after(path: &[u8], kept: usize) -> impl Iterator<Item = &[u8]> {
    let started = path[..kept]
        .iter()
        .rev()
        .take(3)
        .take_while(|byte| !separates(byte))
        .count();
    path[kept - started..].split(separates)
}

fn separates(byte: &u8) -> bool {
    is_separator(char::from(*byte))
}

/// Whether a colon follows the first character, which need not be a letter:
/// `subst` takes others too.
fn starts_with_drive(path: &[u8]) -> bool {
    let is_first_of_a_character = |byte: &&u8| **byte & 0xC0 != 0x80;
    path.iter().skip(1).take(4).find(is_first_of_a_character) == Some(&b':')
}

/// Passes over `bytes` bytes.
fn skip(index: &mut Take<impl BufRead>, bytes: u64) -> io::Result<()> {
    if io::copy(&mut index.take(bytes), &mut io::sink())? == bytes {
        Ok(())
    } else {
        Err(malformed("a length in it goes past its end"))
    }
}

fn array<const N: usize>(index: &mut Take<impl BufRead>) -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    index.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn number(index: &mut Take<impl BufRead>) -> io::Result<u32> {
    array(index).map(u32::from_be_bytes)
}

/// A number of variable length, encoded like the offset of an `OFS_DELTA` entry
/// in a pack (`git help gitformat-pack`): seven bits in each byte, whose eighth
/// says that another one follows, which adds one to what came before it.
fn offset(index: &mut Take<impl BufRead>) -> io::Result<u64> {
    let mut value = 0_u64;
    loop {
        let [byte] = array(index)?;
        value |= u64::from(byte & 0x7F);
        if byte & 0x80 == 0 {
            return Ok(value);
        }
        value = value
            .checked_add(1)
            .and_then(|value| value.checked_mul(0x80))
            .ok_or_else(|| malformed("a number in it is too large"))?;
    }
}

fn hexadecimal(bytes: &[u8]) -> String {
    let digits: Vec<String> = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    digits.concat()
}

fn malformed(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, why)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::git::test_support::{git_in, write_file};
    use crate::test_support::temp_dir;

    const SHA1: usize = 20;
    const SHA256: usize = 32;

    /// A path longer than [`PATH_LEN`] can say.
    fn long_path() -> String {
        ["d".repeat(200), "x".repeat(5000)].join("/")
    }

    fn read(index: &[u8], oid_len: usize) -> io::Result<Option<String>> {
        read_through(index, index.len() as u64, oid_len, |_, _| Ok(())).map(|read| read.shared)
    }

    #[track_caller]
    fn refuses(index: &[u8], oid_len: usize, what: &str) {
        let read = read(index, oid_len);
        assert!(read.is_err(), "{what}: {read:?}");
    }

    /// One entry as it is written in versions 2 and 3, or 4 with `takes` bytes
    /// taken from the path before it. `more` are the flags of version 3.
    fn entry(oid_len: usize, path: &str, more: Option<u16>, takes: Option<&[u8]>) -> Vec<u8> {
        let mut entry = vec![7; STAT + oid_len];
        let len = path.len().min(PATH_LEN.into()) as u16;
        let flags = more.map_or(len, |_| len | EXTENDED);
        entry.extend(flags.to_be_bytes());
        entry.extend(more.into_iter().flat_map(u16::to_be_bytes));
        entry.extend(takes.unwrap_or_default());
        entry.extend(path.bytes());
        entry.push(0);
        if takes.is_none() {
            entry.resize(entry.len().next_multiple_of(8), 0);
        }
        entry
    }

    fn extension(signature: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let size = u32::try_from(data.len()).unwrap().to_be_bytes();
        [signature, size.as_slice(), data].concat()
    }

    /// An index of `parts`, which says that it has `entries` entries.
    fn index(version: u32, entries: u32, oid_len: usize, parts: &[Vec<u8>]) -> Vec<u8> {
        let mut index = b"DIRC".to_vec();
        index.extend(version.to_be_bytes());
        index.extend(entries.to_be_bytes());
        index.extend(parts.concat());
        index.extend(vec![0xEE; oid_len]);
        index
    }

    /// The indexes that git itself writes, in every version and with both
    /// lengths of object ids, split and whole.
    #[test]
    fn test_it_says_what_git_says_of_gits_own_indexes() {
        for (format, oid_len) in [("sha1", SHA1), ("sha256", SHA256)] {
            let (base, _guard) = temp_dir("index-file");
            let format = format!("--object-format={format}");
            git_in(&base, &["init", "-b", "main", &format]);
            // One changed entry does not make git write a new shared part.
            git_in(&base, &["config", "splitIndex.maxPercentChange", "100"]);
            let written = || fs::read(base.join(".git/index")).unwrap();
            let ours = || read(&written(), oid_len).unwrap();
            for name in ["a.txt", "dir/a.txt", "dir/ab.txt", "e.txt"] {
                write_file(&base, name, "one\n");
            }
            git_in(&base, &["add", "."]);
            let blob = git_in(&base, &["rev-parse", ":a.txt"]).stdout_trimmed();
            let long = format!("100644,{blob},{}", long_path());
            git_in(&base, &["update-index", "--add", "--cacheinfo", &long]);
            for version in ["2", "3", "4"] {
                let new = format!("new-{version}.txt");
                write_file(&base, &new, "new\n");
                // Git writes version 3 only for an entry with more flags, which
                // one that is only announced has.
                let how = if version == "2" {
                    "--verbose"
                } else {
                    "--intent-to-add"
                };
                git_in(&base, &["update-index", "--index-version", version]);
                git_in(&base, &["update-index", "--split-index"]);
                // One entry of the shared part is replaced, and one is new.
                write_file(&base, "a.txt", version);
                git_in(&base, &["add", "a.txt"]);
                git_in(&base, &["add", how, &new]);
                assert_eq!(written()[7].to_string(), version);
                assert_ne!(written()[8..12], [0; 4], "entries of its own");
                let gits = git_in(&base, &["rev-parse", "--shared-index-path"]).stdout_trimmed();
                let shared = ours().map(|name| format!(".git/sharedindex.{name}"));
                assert_eq!(shared, Some(gits), "{format} {version}");

                git_in(&base, &["update-index", "--no-split-index"]);
                assert_eq!(written()[7].to_string(), version);
                assert_eq!(ours(), None, "{format} {version}");
                git_in(&base, &["add", &new]);
            }
        }
    }

    /// A flag that is set where it says makes git say the same of the same entries.
    #[test]
    fn test_it_finds_the_submodules_and_their_flags_where_git_does() {
        for (format, oid_len) in [("sha1", SHA1), ("sha256", SHA256)] {
            let (base, _guard) = temp_dir("index-modules");
            let format = format!("--object-format={format}");
            git_in(&base, &["init", "-b", "main", &format]);
            write_file(&base, "a.txt", "one\n");
            git_in(&base, &["add", "."]);
            let oid = "ab".repeat(oid_len);
            for name in ["dir/sub", "dir/submodule", "z"] {
                let link = format!("160000,{oid},{name}");
                git_in(&base, &["update-index", "--add", "--cacheinfo", &link]);
            }
            for version in ["2", "3", "4"] {
                git_in(&base, &["update-index", "--index-version", version]);
                if version == "3" {
                    // An entry with more flags makes it one of version 3.
                    write_file(&base, "b.txt", "");
                    git_in(&base, &["add", "--intent-to-add", "b.txt"]);
                    git_in(&base, &["update-index", "--skip-worktree", "dir/sub"]);
                }
                let path = base.join(".git/index");
                let mut index = fs::read(&path).unwrap();
                assert_eq!(index[7].to_string(), version);
                let listed = submodules(&index[..], index.len() as u64, oid_len).unwrap();
                let names: Vec<_> = listed.submodules.iter().map(|(name, _)| name).collect();
                assert_eq!(names, ["dir/sub", "dir/submodule", "z"].map(str::as_bytes));
                let skipped = listed.submodules.iter().map(|(_, entry)| entry.is_skipped);
                assert!(skipped.eq([version != "2", false, false]), "{version}");
                assert_eq!(listed.assumed, []);
                for (name, entry) in listed.submodules {
                    let at = usize::try_from(entry.flags_at).unwrap();
                    assert_eq!(index[at..at + 2], entry.flags.to_be_bytes(), "{name:?}");
                    index[at..at + 2].copy_from_slice(&(entry.flags | ASSUME_VALID).to_be_bytes());
                }
                fs::write(&path, index).unwrap();
                // A small letter says "assume unchanged".
                let said = git_in(&base, &["ls-files", "-v"]).stdout_trimmed();
                let marked: Vec<&str> = said
                    .lines()
                    .filter(|line| line.starts_with(|tag: char| tag.is_ascii_lowercase()))
                    .map(|line| &line[2..])
                    .collect();
                assert_eq!(marked, ["dir/sub", "dir/submodule", "z"], "{said}");
            }

            git_in(&base, &["update-index", "--assume-unchanged", "a.txt"]);
            let path = base.join(".git/index");
            let mut index = fs::read(&path).unwrap();
            let listed = submodules(&index[..], index.len() as u64, oid_len).unwrap();
            assert_eq!(listed.submodules.len(), 3);
            for entry in listed.assumed {
                let at = usize::try_from(entry.flags_at).unwrap();
                index[at..at + 2].copy_from_slice(&(entry.flags & !ASSUME_VALID).to_be_bytes());
            }
            fs::write(&path, index).unwrap();
            let said = git_in(&base, &["ls-files", "-v", "a.txt"]).stdout_trimmed();
            assert_eq!(said, "H a.txt", "the mark of the only other one is gone");
        }
    }

    /// `path` in version 2, with `mode` and the side `stage` of a merge.
    fn staged(path: &str, mode: u32, stage: u8) -> Vec<u8> {
        let mut entry = entry(SHA1, path, None, None);
        entry[24..28].copy_from_slice(&mode.to_be_bytes());
        entry[STAT + SHA1] |= stage << 4;
        entry
    }

    /// Submodules that git could still look into are not passed over.
    #[test]
    fn test_an_index_that_does_not_have_its_submodules_is_refused() {
        let list = |entries: &[Vec<u8>], rest: Vec<u8>| {
            let parts = [entries, &[rest]].concat();
            let count = u32::try_from(entries.len()).unwrap();
            let index = index(2, count, SHA1, &parts);
            submodules(&index[..], index.len() as u64, SHA1)
        };
        let file = |path| staged(path, 0o100_644, 0);
        let sides = [1, 2, 3].map(|side| staged("m", SUBMODULE, side));
        // Only the lower half of the mode's 32 bits counts for git.
        let odd = [file("a\nb"), staged("l", 0xFFFF_0000 | SUBMODULE, 0)];
        let good = list(&[&odd[..], &sides].concat(), Vec::new()).unwrap();
        let names: Vec<_> = good.submodules.iter().map(|(name, _)| &name[..]).collect();
        assert_eq!(names, [b"l", b"m", b"m", b"m"]);
        assert_eq!(good.with_line_feed, [b"a\nb"]);

        for (what, entries, rest) in [
            ("two paths", vec![file("b"), file("a")], Vec::new()),
            ("a path twice", vec![file("a"), file("a")], Vec::new()),
            (
                "two sides",
                [&sides[1..2], &sides[..1]].concat(),
                Vec::new(),
            ),
            ("a folder", vec![staged("a/", SPARSE_FOLDER, 0)], Vec::new()),
            ("a part", vec![file("a")], extension(b"link", &[1; SHA1])),
        ] {
            assert!(list(&entries, rest).is_err(), "{what}");
        }

        // Each takes all of the long path but its last byte from the one before.
        let long = "x".repeat(MAX_PATH - 1);
        let many = |count: u8| {
            let entries: Vec<Vec<u8>> = (1..=u8::MAX)
                .filter(|last| !matches!(last, b'/' | b'\\'))
                .take(count.into())
                .enumerate()
                .map(|(at, last)| {
                    let (path, takes) = if at == 0 { (&long[..], 0) } else { ("", 1) };
                    let mut entry = entry(SHA1, path, None, Some(&[takes]));
                    entry.insert(entry.len() - 1, last);
                    entry[24..28].copy_from_slice(&SUBMODULE.to_be_bytes());
                    entry[STAT + SHA1..STAT + SHA1 + 2].copy_from_slice(&PATH_LEN.to_be_bytes());
                    entry
                })
                .collect();
            let index = index(4, count.into(), SHA1, &entries);
            submodules(&index[..], index.len() as u64, SHA1)
        };
        let most = u8::try_from(MAX_NAMED / MAX_PATH).unwrap();
        assert_eq!(many(most).unwrap().submodules.len(), usize::from(most));
        assert!(many(most + 1).is_err(), "a small file with long names");
    }

    /// Git keeps the path of each entry in full, so a small index of version 4
    /// could take all memory.
    #[test]
    fn test_the_paths_of_an_index_are_bounded_together() {
        let long = "x".repeat(MAX_PATH);
        let many = |count: usize| {
            let mut entries = vec![entry(SHA1, "", None, Some(&[0]))];
            entries[0].splice(STAT + SHA1 + 3..STAT + SHA1 + 3, long.bytes());
            entries.resize(count, entry(SHA1, "", None, Some(&[0])));
            for entry in &mut entries {
                entry[STAT + SHA1..STAT + SHA1 + 2].copy_from_slice(&PATH_LEN.to_be_bytes());
            }
            read(&index(4, count as u32, SHA1, &entries), SHA1)
        };
        let most = MAX_PATHS / MAX_PATH;
        assert_eq!(many(most).unwrap(), None);
        assert!(many(most + 1).is_err());
    }

    /// Only the own part of a split index has entries without a name, which
    /// replace one of the shared part.
    #[test]
    fn test_only_a_split_index_has_an_entry_without_a_name() {
        let nameless = |rest: Vec<u8>| index(2, 1, SHA1, &[entry(SHA1, "", None, None), rest]);
        let split = nameless(extension(b"link", &[0xAB; SHA1]));
        assert_eq!(read(&split, SHA1).unwrap(), Some("ab".repeat(SHA1)));
        refuses(&nameless(Vec::new()), SHA1, "in a whole index");
        let whole = nameless(extension(b"link", &[0; SHA1]));
        refuses(&whole, SHA1, "without a shared part");
    }

    /// Whatever is cut off, and whatever length or count is a lie, it is refused.
    #[test]
    fn test_a_broken_index_is_refused() {
        for oid_len in [SHA1, SHA256] {
            let name = vec![0xAB; oid_len];
            let link = extension(b"link", &[&name[..], b"bitmaps"].concat());
            let long = long_path();
            let old = |more| {
                let path = |path| entry(oid_len, path, more, None);
                vec![path("a"), path("dir/file.txt"), path(&long)]
            };
            // "dir/file.txt", then "dir/fine", then the long path.
            let mut packed = vec![
                entry(oid_len, "dir/file.txt", None, Some(&[0])),
                entry(oid_len, "ne", Some(1), Some(&[6])),
                entry(oid_len, &long, None, Some(&[8])),
            ];
            packed[1][STAT + oid_len + 1] = 8;
            for (version, entries) in [(2, old(None)), (3, old(Some(1))), (4, packed)] {
                let tree = extension(b"TREE", &[9; 30]);
                let parts = [&entries[..], &[tree, link.clone()]].concat();
                let good = index(version, 3, oid_len, &parts);
                let without_link = good.len() - link.len();
                let mut names = Vec::new();
                let whole = read_through(&good[..], good.len() as u64, oid_len, |path, _| {
                    names.push(String::from_utf8(path.to_vec()).unwrap());
                    Ok(())
                });
                let before_checksum = (without_link - oid_len) as u64;
                assert_eq!(
                    whole.unwrap(),
                    Extensions {
                        shared: Some("ab".repeat(oid_len)),
                        trees: Some(before_checksum - 38..before_checksum),
                    },
                    "version {version}"
                );
                let second = ["dir/file.txt", "dir/fine"][usize::from(version == 4)];
                let first = ["a", "dir/file.txt"][usize::from(version == 4)];
                assert_eq!(names, [first, second, &long], "version {version}");

                for len in 0..good.len() {
                    // Cut exactly before an extension it is an index again.
                    let ends = [without_link, without_link - 38];
                    if !ends.contains(&len) {
                        refuses(&good[..len], oid_len, &format!("{version} cut at {len}"));
                    }
                }
                for count in [0, 1, 2, 4, u32::MAX] {
                    let lie = index(version, count, oid_len, &parts);
                    refuses(&lie, oid_len, &format!("{version} with {count} entries"));
                }
                // The file is shorter than it was when it was measured.
                let long = read_through(&good[..], good.len() as u64 + 1, oid_len, |_, _| Ok(()));
                assert!(long.is_err(), "{long:?}");
            }
        }
    }

    #[test]
    fn test_a_lie_about_a_length_is_refused() {
        let one = |entry: Vec<u8>| index(2, 1, SHA1, &[entry]);
        let good = one(entry(SHA1, "a.txt", None, None));
        assert_eq!(read(&good, SHA1).unwrap(), None);
        refuses(&good, SHA256, "the other length of an object id");

        let flags = 12 + STAT + SHA1;
        for (what, at, byte) in [
            ("a signature", 0, b'X'),
            ("version 1", 7, 1),
            ("version 5", 7, 5),
            ("a longer path", flags + 1, 6),
            ("a shorter path", flags + 1, 4),
            ("a path of 4095 bytes", flags + 1, 0xFF),
            ("more flags in version 2", flags, 0x40),
        ] {
            let mut bad = good.clone();
            bad[at] = byte;
            refuses(&bad, SHA1, what);
        }

        // All lengths of these are right, so that only the version is wrong.
        let more = entry(SHA1, "a.txt", Some(1), None);
        assert!(read(&index(3, 1, SHA1, std::slice::from_ref(&more)), SHA1).is_ok());
        refuses(&index(2, 1, SHA1, &[more]), SHA1, "two more bytes of flags");

        let long = |len| index(2, 1, SHA1, &[entry(SHA1, &"x".repeat(len), None, None)]);
        assert_eq!(read(&long(MAX_PATH), SHA1).unwrap(), None);
        refuses(&long(MAX_PATH + 1), SHA1, "a path that no system opens");

        // Version 4: the first path has nothing before it to take.
        for (what, takes) in [
            ("one byte", &[1][..]),
            ("the largest number there is", &[0xFF; 9]),
            ("a number without an end", &[0xFF; 80]),
        ] {
            let entry = entry(SHA1, "a.txt", None, Some(takes));
            refuses(&index(4, 1, SHA1, &[entry]), SHA1, what);
        }

        let with = |extensions: &[u8]| index(2, 0, SHA1, &[extensions.to_vec()]);
        let name = [0xAB; SHA1];
        let link = extension(b"link", &name);
        assert_eq!(read(&with(&link), SHA1).unwrap(), Some("ab".repeat(SHA1)));
        let none = with(&extension(b"link", &[0; SHA1]));
        assert_eq!(read(&none, SHA1).unwrap(), None);
        let mut too_long = link.clone();
        too_long[4..8].fill(0xFF);
        // As long as a name with the extension that follows, which has no data.
        let short = [extension(b"link", &name[8..]), extension(b"TREE", b"")].concat();
        for (what, extensions) in [
            ("a link that is too short", extension(b"link", &name[1..])),
            ("a short link before another extension", short),
            ("a link without a name", extension(b"link", b"")),
            ("a link that goes past the end", too_long),
            ("two links", [&link[..], &link].concat()),
            ("two lists of trees", extension(b"TREE", b"x").repeat(2)),
            ("an extension git must know", extension(b"lost", b"")),
            ("half an extension", b"TREE\0\0".to_vec()),
        ] {
            refuses(&with(&extensions), SHA1, what);
        }
    }

    /// Git refuses to add such a name, or adds it written another way, and does
    /// not look for one in an index that it loads.
    #[test]
    fn test_a_name_that_leads_out_or_that_git_writes_another_way_is_refused() {
        let whole = |name: &str| read(&index(2, 1, SHA1, &[entry(SHA1, name, None, None)]), SHA1);
        // In version 4, with the first `kept` bytes from the entry before.
        let packed = |name: &str, kept: usize| {
            let before = format!("{}zz", &name[..kept]);
            let mut second = entry(SHA1, &name[kept..], None, Some(&[2]));
            second[STAT + SHA1 + 1] = name.len() as u8;
            let parts = [entry(SHA1, &before, None, Some(&[0])), second];
            read(&index(4, 2, SHA1, &parts), SHA1)
        };
        let everywhere = [
            "../a",
            "..",
            "d/../a",
            "d/..",
            "./../a",
            "/a",
            "//host/share/a",
            "d//f",
            "d/./f",
            "./f0",
            "f0/",
            "f0/.",
            ".",
        ];
        let on_windows = [
            r"..\a",
            r"d\..\a",
            r"d/..\a",
            r"\a",
            r"d\a",
            r"\\host\share\a",
            r"\\?\C:\a",
            "C:/a",
            "C:a",
            "\u{e4}:/a",
        ];
        let inside = [
            "...", "..a", "a..", "d/a../b", "d/.../b", "d/..a", "d./.a", "d/a:b", "ab:c", "d/a",
            "a.", "d/a.",
        ];
        for name in everywhere {
            assert!(whole(name).is_err(), "{name}");
        }
        for name in on_windows {
            assert_eq!(whole(name).is_err(), cfg!(windows), "{name}");
        }
        for name in inside {
            assert_eq!(whole(name).unwrap(), None, "{name}");
        }
        for (name, is_right) in [("d/", true), ("d//", false), ("./", false), ("/", false)] {
            let folder = index(2, 1, SHA1, &[staged(name, SPARSE_FOLDER, 0)]);
            assert_eq!(read(&folder, SHA1).is_ok(), is_right, "the folder {name}");
        }
        // Wherever the part that is taken from the path before ends, unless
        // that path is refused for itself.
        for name in [&everywhere[..], &on_windows, &inside].concat() {
            for kept in (0..=name.len()).filter(|&at| name.is_char_boundary(at)) {
                assert_eq!(
                    packed(name, kept).is_err(),
                    whole(name).is_err(),
                    "{name} after {kept} bytes"
                );
            }
        }
    }

    /// No single byte, whatever it says, makes the reader stop in another way.
    #[test]
    fn test_no_byte_makes_it_panic() {
        let parts = [
            entry(SHA1, "dir/file.txt", Some(1), Some(&[0])),
            entry(SHA1, "x", None, Some(&[12])),
            extension(b"link", &[0xAB; SHA1]),
        ];
        let good = index(4, 2, SHA1, &parts);
        assert_eq!(read(&good, SHA1).unwrap(), Some("ab".repeat(SHA1)));
        for at in 0..good.len() {
            for byte in 0..=u8::MAX {
                let mut bad = good.clone();
                bad[at] = byte;
                // An answer is always the name of a file in one directory.
                if let Ok(Some(name)) = read(&bad, SHA1) {
                    assert_eq!(name.len(), 2 * SHA1);
                    assert!(name.bytes().all(|digit| digit.is_ascii_hexdigit()));
                }
            }
        }
    }
}
