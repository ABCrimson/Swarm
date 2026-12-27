//! A git directory of our own, in which git can be asked about a worktree
//! without obeying its repository.
//!
//! The repository of a thread is an agent's, and a plain `git diff` in it runs
//! what its configuration names: it runs the clean filter and `core.fsmonitor`,
//! and it writes the index, even with `GIT_OPTIONAL_LOCKS=0`, `--no-ext-diff`
//! and `--no-textconv`. So each read makes a private directory in the system's
//! temp directory, with its own configuration, a copy of the worktree's index
//! and the repository's objects behind it, and git runs there
//! ([`Sealed::run`]). The repository itself is asked only where it is
//! ([`locate`]) and four things more ([`ask`]), none of which starts a program.
//!
//! Three doors stay shut that a configuration alone does not shut:
//!
//! - For a submodule that is checked out, `git diff` starts `git status` in it,
//!   which obeys the submodule's own configuration. `.gitmodules` can ask for
//!   it against `diff.ignoreSubmodules`, so [`Sealed::run`] gives every `diff`
//!   `--ignore-submodules=dirty`.
//! - Git writes no object that one of its object directories has, and sets that
//!   object's time to now instead, in the repository too. `hash-object -w`
//!   stores only what is not there, and `write-tree` does not see the
//!   repository's objects.
//! - A crash or a kill leaves the private directory behind, with a copy of the
//!   index and perhaps a file's content. Every read removes the ones that are
//!   over an hour old ([`sweep`]).
//!
//! What this does not cover: git follows the worktree's `.git` file and the
//! `objects/info/alternates` of the repository to wherever they lead, and reads
//! the files that its configuration includes, as every git command there does.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use uuid::Uuid;

use super::cli::{self, Bounded, Bounds, GitOutput, READ_TIMEOUT, SCAN_TIMEOUT, args_in};
use super::inside::{open_regular, read_at_most};
use super::repo::{self, Location};
use crate::error::AppError;

/// What a person reads when the folder of a thread is no worktree any more.
pub(super) const NOT_A_WORKTREE: &str =
    "This Thread's Folder Is No Longer A Git Worktree, So Its Files Cannot Be Compared.";

/// The largest index that is copied, and the largest shared part of one.
const MAX_INDEX: u64 = 512 * 1024 * 1024;

/// How much of an index is copied between two looks at the clock.
const COPY_PIECE: u64 = 1024 * 1024;

/// The largest `info/exclude` and `info/attributes` that are copied.
const MAX_INFO: u64 = 1024 * 1024;

/// The most that the repository may say to one question of [`ask`].
const MAX_ANSWER: usize = 1024 * 1024;

/// The most that the refresh of the index may say: it names every unmerged file.
const MAX_REFRESH: usize = 16 * 1024 * 1024;

/// The most that git may say of one object: its name.
const MAX_OBJECT_NAME: usize = 1024;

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
    /// The environment of every run, but for the repository's objects.
    env: Vec<(&'static str, OsString)>,
    /// The repository's objects, as `GIT_ALTERNATE_OBJECT_DIRECTORIES` takes them.
    objects: OsString,
    until: Instant,
}

impl Sealed {
    /// A private git directory for one read of `worktree`; everything after it
    /// ends by `until`.
    ///
    /// # Errors
    ///
    /// * [`AppError::ThreadRead`] with [`NOT_A_WORKTREE`]: `worktree` is not the
    ///   root of a worktree.
    /// * [`AppError::GitTimeout`]: `until` came first.
    /// * [`AppError::Git`]: git could not read the repository, or the private
    ///   directory could not be made.
    pub(super) fn open(worktree: &Path, until: Instant) -> Result<Self, AppError> {
        let sealed = Self::assemble(worktree, until)?;
        // Takes "assume unchanged" away where the file differs. Exit status 1
        // is an unmerged entry. Anything else would leave changes hidden.
        let refresh = ["update-index", "-q", "--really-refresh"];
        let refreshed = sealed.run(&refresh, None, MAX_REFRESH)?;
        match refreshed.output.status.code() {
            Some(0 | 1) if !refreshed.cut => Ok(sealed),
            _ => Err(refused("update-index", &refreshed.output)),
        }
    }

    /// Everything of [`Self::open`] but the refresh of the copied index.
    fn assemble(worktree: &Path, until: Instant) -> Result<Self, AppError> {
        let location = locate(worktree)?;
        let root = location.toplevel.canonicalize()?;
        let head = head(&location.toplevel, until)?;
        let sha256 = is_sha256(&location.toplevel, until)?;
        let settings = settings(&location.toplevel, until)?;

        let temp = std::path::absolute(std::env::temp_dir())?;
        sweep(&temp, SystemTime::now());
        let private = PrivateDir::create(&temp)?;
        let dir = private.0.as_path();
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
        copy_index(&location, dir, until)?;

        let env = vec![
            ("GIT_DIR", dir.into()),
            ("GIT_WORK_TREE", location.toplevel.clone().into()),
            ("GIT_CONFIG_NOSYSTEM", "1".into()),
            ("GIT_CONFIG_GLOBAL", dir.join("empty").into()),
            ("GIT_ATTR_NOSYSTEM", "1".into()),
            ("GIT_LITERAL_PATHSPECS", "1".into()),
            ("GIT_NO_LAZY_FETCH", "1".into()),
            ("GIT_NO_REPLACE_OBJECTS", "1".into()),
            ("GIT_PAGER", "cat".into()),
        ];
        Ok(Self {
            objects: quoted(&location.common_dir.join("objects").to_string_lossy()).into(),
            private,
            toplevel: location.toplevel,
            root,
            head,
            env,
            until,
        })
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
            let named = self.start(&name_only, stdin, max_stdout, SCAN_TIMEOUT)?;
            let is_there = ["cat-file", "-e", &named.output.stdout_trimmed()];
            if named.cut
                || !named.output.success()
                || self
                    .start(&is_there, None, MAX_OBJECT_NAME, SCAN_TIMEOUT)?
                    .output
                    .success()
            {
                return Ok(named);
            }
        }
        self.start(args, stdin, max_stdout, SCAN_TIMEOUT)
    }

    /// [`Self::run`] without standard input, stopped after `limit` if that
    /// comes before the end of the read.
    pub(super) fn run_within(
        &self,
        limit: Duration,
        args: &[&str],
        max_stdout: usize,
    ) -> Result<Bounded, AppError> {
        self.start(args, None, max_stdout, limit)
    }

    fn start(
        &self,
        args: &[&str],
        stdin: Option<&[u8]>,
        max_stdout: usize,
        limit: Duration,
    ) -> Result<Bounded, AppError> {
        let command = cli::subcommand(args);
        let mut args = args.to_vec();
        let mut env = self.env.clone();
        if command == "diff" {
            args.insert(1, "--ignore-submodules=dirty");
        }
        if command != "write-tree" {
            env.push(("GIT_ALTERNATE_OBJECT_DIRECTORIES", self.objects.clone()));
        }
        bounded(
            &args_in(&self.toplevel, &args),
            &Bounds {
                env: &env,
                stdin,
                max_stdout,
                timeout: limit.min(self.time_left()),
            },
        )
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

    /// The worktree's canonical root, for `inside::find`. On Windows it is
    /// verbatim, and no path for git.
    pub(super) fn root(&self) -> &Path {
        &self.root
    }

    /// `HEAD`'s commit; `None` on a branch without one.
    pub(super) fn head(&self) -> Option<&str> {
        self.head.as_deref()
    }

    #[cfg(test)]
    fn dir(&self) -> &Path {
        &self.private.0
    }
}

/// The private directory itself, removed on drop.
#[derive(Debug)]
struct PrivateDir(PathBuf);

impl PrivateDir {
    /// Creates one below `temp`, for this user alone. One that is there already
    /// is an error.
    fn create(temp: &Path) -> io::Result<Self> {
        let dir = temp.join(format!("{PREFIX}{}", Uuid::new_v4()));
        #[cfg_attr(windows, expect(unused_mut, reason = "the unix arm sets the mode"))]
        let mut builder = DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir)?;
        Ok(Self(dir))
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
fn bounded(args: &[String], bounds: &Bounds<'_>) -> Result<Bounded, AppError> {
    let ran = if bounds.timeout.is_zero() {
        Err(late(cli::subcommand(args)))
    } else {
        cli::run_bounded(args, bounds)
    };
    ran.map_err(|error| match error {
        AppError::GitTimeout { command, .. } => late(command),
        other => other,
    })
}

fn late(command: String) -> AppError {
    AppError::GitTimeout {
        command,
        timeout: SCAN_TIMEOUT,
    }
}

pub(super) fn refused(command: &str, output: &GitOutput) -> AppError {
    AppError::Git(format!("`git {command}` failed: {}", output.stderr.trim()))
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

/// Asks the repository itself, in `toplevel`. Only for the questions of this
/// module, which were seen to start no program and to write nothing.
fn ask(toplevel: &Path, until: Instant, args: &[&str]) -> Result<GitOutput, AppError> {
    let mut quiet = vec!["-c", "core.fsmonitor=false"];
    quiet.extend(args);
    let args = args_in(toplevel, &quiet);
    let time_left = until.saturating_duration_since(Instant::now());
    let asked = bounded(
        &args,
        &Bounds {
            env: &[],
            stdin: None,
            max_stdout: MAX_ANSWER,
            timeout: time_left.min(READ_TIMEOUT),
        },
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
        // Files marked "skip worktree" that are on disk are compared all the same.
        "sparseCheckout = true".to_owned(),
    ];
    for (key, value) in settings {
        lines.push(format!("{key} = {}", config_value(value)?));
    }
    lines.extend(["[protocol]".to_owned(), "allow = never".to_owned()]);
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

/// Copies `info/<name>` of the repository, if it is there.
fn copy_info(common_dir: &Path, dir: &Path, name: &str) -> Result<(), AppError> {
    let from = common_dir.join("info").join(name);
    let Some((mut file, _)) = absent_is_fine(open_regular(&from))? else {
        return Ok(());
    };
    let bytes = read_at_most(&mut file, MAX_INFO)?
        .ok_or_else(|| AppError::Git(format!("{} is too large to be read", from.display())))?;
    fs::write(dir.join("info").join(name), bytes)?;
    Ok(())
}

/// Copies the worktree's index, if it has one, and the shared part of a split one.
fn copy_index(location: &Location, dir: &Path, until: Instant) -> Result<(), AppError> {
    let index = location.git_dir.join("index");
    if !copy_aged(&index, &dir.join("index"), until)? {
        return Ok(());
    }
    let which = ["rev-parse", "--path-format=absolute", "--shared-index-path"];
    let output = ask(&location.toplevel, until, &which)?;
    if !output.success() {
        return Err(refused("rev-parse", &output));
    }
    // Only git's line terminator goes: a directory's name may end in a space.
    let text = String::from_utf8_lossy(&output.stdout);
    let shared = Path::new(text.trim_end_matches(['\r', '\n']));
    if let Some(name) = shared.file_name()
        && !copy_aged(shared, &dir.join(name), until)?
    {
        return Err(AppError::Git(format!(
            "{} is missing, which the index is a part of",
            shared.display()
        )));
    }
    Ok(())
}

/// Copies the index file `from` to `to` and gives the copy the age of the
/// original; `false` when there is none.
///
/// Git calls an entry clean without reading the file when the file is older
/// than the index. A copy with today's time would hide a file that was changed
/// in the second in which the index was written.
fn copy_aged(from: &Path, to: &Path, until: Instant) -> Result<bool, AppError> {
    let Some((mut file, bytes)) = absent_is_fine(open_regular(from))? else {
        return Ok(false);
    };
    let too_large = || AppError::Git(format!("{} is too large to be copied", from.display()));
    if bytes > MAX_INDEX {
        return Err(too_large());
    }
    let written_at = file.metadata()?.modified()?;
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
    Ok(true)
}

#[cfg(test)]
mod tests {
    use std::assert_matches;

    use super::*;
    use crate::git::cli::CREATE_TIMEOUT;
    use crate::git::test_support::{TempRepo, arm, bytes_below, git_in, link_dir, write_file};
    use crate::test_support::temp_dir;

    fn soon() -> Instant {
        Instant::now() + SCAN_TIMEOUT
    }

    /// The time of the copied index, before anything of git's rewrote it.
    fn private_index_time(worktree: &Path) -> SystemTime {
        let sealed = Sealed::assemble(worktree, soon()).unwrap();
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
            env: &[
                ("GIT_CONFIG_NOSYSTEM", "1".into()),
                (
                    "GIT_CONFIG_GLOBAL",
                    repo.base().join("empty.cfg").into_os_string(),
                ),
                ("GIT_ASKPASS", OsString::new()),
            ],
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
        let make_old = || {
            for path in bytes_below(&objects).into_keys() {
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
            times_below(&objects)
        };
        let store = ["hash-object", "-w", "--stdin"];

        let old = make_old();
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

        let old = make_old();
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
        let names = sealed
            .run(&["diff", "--name-only", "HEAD"], None, 1000)
            .unwrap();
        assert_eq!(names.output.stdout_trimmed(), "assumed.txt\nskipped.txt");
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
