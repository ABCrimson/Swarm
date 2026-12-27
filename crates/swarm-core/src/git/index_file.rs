//! Which other file a worktree's index is a part of, read from the index file.
//!
//! Git can be asked (`git rev-parse --shared-index-path`), but it loads the
//! index to answer, and loading one can start a program that the repository
//! names: a sparse index that is loaded in full needs trees, and in a partial
//! clone a missing tree is fetched. So the file is read here, as `git help
//! gitformat-index` describes it: past the entries to the extensions, one of
//! which (`link`) names the shared part of a split index.
//!
//! The file may be an agent's work. Every length is checked against what is
//! left of the file, nothing of the file is kept in memory, and whatever does
//! not parse is an error. The checksum at the end is not: git loads an index
//! without looking at it, too.

use std::io::{self, BufRead, Read, Take};

/// The part of an entry before the object id: ten numbers of 32 bits.
const STAT: usize = 40;

/// The longest object id, that of SHA-256.
const MAX_OID: usize = 32;

/// The flag of an entry that says that 16 more flags follow.
const EXTENDED: u16 = 0x4000;

/// The bits of an entry's flags that hold the length of its path, and the
/// value that they hold when it is that long or longer.
const PATH_LEN: u16 = 0x0FFF;

/// The name, in hexadecimal digits, of the shared part of the index `file`,
/// which is `bytes` long; `None` when it is whole. Of a file that is no index
/// it is an error.
///
/// `oid_len` is the length of an object id in the repository: 20 bytes, or 32
/// with SHA-256.
pub(super) fn shared_part(
    file: impl BufRead,
    bytes: u64,
    oid_len: usize,
) -> io::Result<Option<String>> {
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
    let mut path_len = 0;
    for _ in 0..number(index)? {
        path_len = skip_entry(index, version, oid_len, path_len)?;
    }

    let mut shared = None;
    while index.limit() > 0 {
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
            // A capital letter says that it may be passed over. `sdir` only says
            // that the index is sparse.
            b"sdir" | [b'A'..=b'Z', ..] => skip(index, size)?,
            _ => return Err(malformed("it has an extension that is not known")),
        }
    }
    // An id of zeros names no file: the index is split and has all entries.
    Ok(shared.filter(|name| name.bytes().any(|digit| digit != b'0')))
}

/// Passes over one entry and gives the length of its path. In version 4 the
/// path starts with a part of the one before, which was `previous` long.
fn skip_entry(
    index: &mut Take<impl BufRead>,
    version: u32,
    oid_len: usize,
    previous: u64,
) -> io::Result<u64> {
    index.read_exact(&mut [0; STAT + MAX_OID][..STAT + oid_len])?;
    let flags = u16::from_be_bytes(array(index)?);
    let mut size = (STAT + oid_len + 2) as u64;
    if flags & EXTENDED != 0 {
        if version == 2 {
            return Err(malformed("an entry has flags of a later version"));
        }
        array::<2>(index)?;
        size += 2;
    }
    let kept = if version == 4 {
        previous
            .checked_sub(offset(index)?)
            .ok_or_else(|| malformed("a path takes more from the one before than that has"))?
    } else {
        0
    };
    let path_len = kept + skip_text(index)?;
    if path_len.min(PATH_LEN.into()) != u64::from(flags & PATH_LEN) {
        return Err(malformed("a path is not as long as its entry says"));
    }
    if version < 4 {
        // One to eight NULs make the size a multiple of eight; the first one
        // ended the path.
        size += path_len + 1;
        skip(index, size.next_multiple_of(8) - size)?;
    }
    Ok(path_len)
}

/// Passes over a text and the NUL that ends it, and gives the text's length.
fn skip_text(index: &mut Take<impl BufRead>) -> io::Result<u64> {
    let mut len = 0;
    loop {
        let piece = index.fill_buf()?;
        if piece.is_empty() {
            return Err(malformed("a path does not end"));
        }
        let end = piece.iter().position(|&byte| byte == 0);
        let text = end.unwrap_or(piece.len());
        index.consume(text + usize::from(end.is_some()));
        len += text as u64;
        if end.is_some() {
            return Ok(len);
        }
    }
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
        shared_part(index, index.len() as u64, oid_len)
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
                let whole = read(&good, oid_len).unwrap();
                assert_eq!(whole, Some("ab".repeat(oid_len)), "version {version}");

                let without_link = good.len() - link.len();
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
                let long = shared_part(&good[..], good.len() as u64 + 1, oid_len);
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
        for (what, extensions) in [
            ("a link that is too short", extension(b"link", &name[1..])),
            ("a link without a name", extension(b"link", b"")),
            ("a link that goes past the end", too_long),
            ("two links", [&link[..], &link].concat()),
            ("an extension git must know", extension(b"lost", b"")),
            ("half an extension", b"TREE\0\0".to_vec()),
        ] {
            refuses(&with(&extensions), SHA1, what);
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
