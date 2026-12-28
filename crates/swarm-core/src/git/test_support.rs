//! Disposable real-git fixtures for the git module's integration tests.
//! Every test in this module that needs a repository builds it through
//! [`TempRepo`], so the setup (identity, default branch, hermetic
//! config) lives in one place.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use uuid::Uuid;

use super::cli::{self, CREATE_TIMEOUT, GitOutput, args_in};

/// Runs `git -C <dir> args…` and asserts it succeeded.
#[track_caller]
pub(crate) fn git_in(dir: &Path, args: &[&str]) -> GitOutput {
    let argv = args_in(dir, args);
    let out = cli::run(&argv, CREATE_TIMEOUT).expect("git should run");
    assert!(out.success(), "git {args:?} failed: {}", out.stderr);
    out
}

/// A throwaway repository under the system temp directory: `init -b
/// main`, a local identity, `init.defaultBranch=main`, and one commit
/// adding `README.md`. Everything created beside it under
/// [`Self::base`] — linked worktrees, a bare `origin` — is deleted
/// together with it on drop.
pub(crate) struct TempRepo {
    base: PathBuf,
    root: PathBuf,
}

impl TempRepo {
    /// Creates the repository; `tag` names the temp directory so a
    /// leftover one identifies the test that made it.
    #[track_caller]
    pub(crate) fn new(tag: &str) -> Self {
        let base = std::env::temp_dir().join(format!("swarm-git-{tag}-{}", Uuid::new_v4()));
        let root = base.join("repo");
        std::fs::create_dir_all(&root).expect("create the temp repo directory");
        let repo = Self { base, root };
        repo.git(&["init", "-b", "main"]);
        for (key, value) in [
            ("user.email", "swarm-test@example.com"),
            ("user.name", "Swarm Test"),
            // Deterministic base-branch fallback regardless of the
            // host's global config.
            ("init.defaultBranch", "main"),
            // Hermetic against a developer's global signing and
            // line-ending settings.
            ("commit.gpgsign", "false"),
            ("tag.gpgsign", "false"),
            ("core.autocrlf", "false"),
            // Git 2.54 and later packs the objects behind a commit's back once two
            // of them begin with `17`, and tests take single ones away.
            ("maintenance.auto", "false"),
        ] {
            repo.git(&["config", key, value]);
        }
        repo.write("README.md", "hello\n");
        repo.git(&["add", "README.md"]);
        repo.git(&["commit", "-m", "initial"]);
        repo
    }

    /// The repository's toplevel.
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    /// The directory holding the repository and its siblings.
    pub(crate) fn base(&self) -> &Path {
        &self.base
    }

    /// Runs `git args…` in the repository, asserting success.
    #[track_caller]
    pub(crate) fn git(&self, args: &[&str]) -> GitOutput {
        git_in(&self.root, args)
    }

    /// Writes `contents` to `rel` inside the repository, creating
    /// parent directories.
    #[track_caller]
    pub(crate) fn write(&self, rel: &str, contents: &str) {
        write_file(&self.root, rel, contents);
    }

    /// Adds a linked worktree `<base>/<name>` on a new `branch` at
    /// `HEAD`, returning its path.
    #[track_caller]
    pub(crate) fn add_worktree(&self, name: &str, branch: &str) -> PathBuf {
        let path = self.base.join(name);
        let path_arg = path.display().to_string();
        self.git(&["worktree", "add", "-b", branch, &path_arg, "HEAD"]);
        path
    }

    /// Creates a bare repository `<base>/origin.git` whose default
    /// branch is the one checked out here, registers it as `origin`,
    /// and pushes that branch to it. Returns the bare repository's path.
    #[track_caller]
    pub(crate) fn add_bare_origin(&self) -> PathBuf {
        let branch = self
            .git(&["symbolic-ref", "--short", "HEAD"])
            .stdout_trimmed();
        let bare = self.base.join("origin.git");
        let bare_arg = bare.display().to_string();
        std::fs::create_dir_all(&bare).expect("create the bare remote directory");
        git_in(&bare, &["init", "--bare", "-b", &branch]);
        self.git(&["remote", "add", "origin", &bare_arg]);
        self.git(&["push", "origin", &branch]);
        bare
    }
}

impl Drop for TempRepo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

/// Stages `contents` in the repository at `dir` under the raw byte name
/// `name`, through the index alone: `hash-object` stores the blob and
/// `update-index --index-info` records the entry, so nothing with that
/// name touches the filesystem. A name the filesystem cannot hold (APFS
/// refuses a non-UTF-8 one with `EILSEQ`) still reaches the index this
/// way, as it does when such a name arrives in a fetched commit.
///
/// Unix only, like its callers: git for Windows converts every path to
/// UTF-16 to reach the filesystem, and its handling of an index path that
/// does not convert is not what those tests cover.
#[cfg(unix)]
#[track_caller]
pub(crate) fn stage_raw_name(dir: &Path, name: &[u8], contents: &[u8]) {
    let hashed = cli::run_with_stdin(
        &args_in(dir, &["hash-object", "-w", "--stdin"]),
        contents,
        CREATE_TIMEOUT,
    )
    .expect("git should run");
    assert!(
        hashed.success(),
        "git hash-object failed: {}",
        hashed.stderr
    );
    // `-z`: the record is NUL-terminated, so the path is taken verbatim.
    let mut record = format!("100644 {}\t", hashed.stdout_trimmed()).into_bytes();
    record.extend_from_slice(name);
    record.push(0);
    let staged = cli::run_with_stdin(
        &args_in(dir, &["update-index", "-z", "--index-info"]),
        &record,
        CREATE_TIMEOUT,
    )
    .expect("git should run");
    assert!(
        staged.success(),
        "git update-index failed: {}",
        staged.stderr
    );
}

/// Installs `script` as `repo`'s `name` hook through `core.hooksPath`,
/// which every worktree of `repo` shares, and returns the hook's path.
#[track_caller]
pub(crate) fn install_hook(repo: &TempRepo, name: &str, script: &str) -> PathBuf {
    let hooks = repo.base().join("hooks");
    write_file(&hooks, name, script);
    let hook = hooks.join(name);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755))
            .expect("make the hook executable");
    }
    repo.git(&["config", "core.hooksPath", &hooks.display().to_string()]);
    hook
}

/// Fills `repo`'s configuration with programs, each of which writes its name
/// into the returned file, and marks every path of `worktree` for them.
///
/// None of them runs while this configures them. `core.pager` runs only for a
/// terminal, which no test has.
#[track_caller]
pub(crate) fn arm(repo: &TempRepo, worktree: &Path) -> PathBuf {
    let marker = repo.base().join("ran.txt");
    let says = |name: &str| {
        let file = marker.display().to_string().replace('\\', "/");
        format!("echo {name} >> '{file}'")
    };
    let included = repo.base().join("included.cfg");
    std::fs::write(&included, "[core]\n\tpager = false\n")
        .expect("write the included configuration");
    install_hook(
        repo,
        "post-index-change",
        &format!("#!/bin/sh\n{}\n", says("hook")),
    );
    for (key, value) in [
        ("core.fsmonitor", format!("{}; false", says("fsmonitor"))),
        ("core.pager", format!("{}; cat", says("pager"))),
        ("credential.helper", format!("!{}", says("credential"))),
        ("diff.external", format!("{}; true", says("external"))),
        ("diff.evil.textconv", format!("{}; cat", says("textconv"))),
        ("diff.evil.command", format!("{}; true", says("command"))),
        ("filter.evil.clean", format!("{}; cat", says("clean"))),
        ("filter.evil.smudge", format!("{}; cat", says("smudge"))),
        ("filter.evil.required", "true".to_owned()),
        ("include.path", included.display().to_string()),
    ] {
        repo.git(&["config", key, &value]);
    }
    write_file(
        worktree,
        ".gitattributes",
        "* diff=evil\n*.lfs filter=evil\n",
    );
    marker
}

/// Has the `.git` of `worktree` lead to a repository of somebody else, which names
/// programs ([`arm`]), and sees that git runs them there. Returns that repository
/// and the file into which each of them writes its name, which is not there.
#[track_caller]
pub(crate) fn lead_astray(worktree: &Path) -> (TempRepo, PathBuf) {
    let other = TempRepo::new("astray-other");
    let marker = arm(&other, worktree);
    let git_dir = other.root().join(".git");
    let leads = format!("gitdir: {}\n", git_dir.display());
    std::fs::write(worktree.join(".git"), leads).expect("lead the worktree astray");
    git_in(worktree, &["status"]);
    std::fs::remove_file(&marker).expect("git ran a program there");
    (other, marker)
}

/// Every file below `dir` with its bytes; a link counts as its target's text.
#[track_caller]
pub(crate) fn bytes_below(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut below = BTreeMap::new();
    let mut dirs = vec![dir.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(&dir).expect("list a directory") {
            let path = entry.expect("read a directory entry").path();
            let meta = std::fs::symlink_metadata(&path).expect("look at an entry");
            if meta.is_symlink() {
                let target = std::fs::read_link(&path).expect("read a link");
                below.insert(path, target.into_os_string().into_encoded_bytes());
            } else if meta.is_dir() {
                dirs.push(path);
            } else {
                let bytes = std::fs::read(&path).expect("read a file");
                below.insert(path, bytes);
            }
        }
    }
    below
}

/// The bytes of an object id.
pub(crate) fn oid_bytes(oid: &str) -> Vec<u8> {
    (0..oid.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&oid[at..at + 2], 16).expect("an object id"))
        .collect()
}

/// Puts a pack into the repository of `dir` that has, for each pair of
/// `objects`, the second one under the name of the first. Git does not check
/// what a pack calls an object, and looks into a pack of a smaller `age` first
/// until it has read from another one.
#[track_caller]
pub(crate) fn put_pack(dir: &Path, objects: &[(&str, &str)], age: Duration) {
    // A second version of the index of a pack: 256 numbers follow its start, and
    // then a column each of names, checksums and places.
    const NAMES: usize = 8 + 256 * 4;
    let path = |name| {
        let path = git_in(dir, &["rev-parse", "--git-path", name]).stdout_trimmed();
        let path = dir.join(path);
        std::fs::create_dir_all(&path).expect("create a directory for packs");
        path
    };
    // Git's own pack stays where git does not look for one.
    let (packs, made) = (path("objects/pack"), path("swarm-made").join("pack"));
    let made = made.display().to_string();
    let list: Vec<&str> = objects.iter().flat_map(|(_, oid)| [oid, "\n"]).collect();
    let list = list.concat();
    let pack = args_in(dir, &["pack-objects", "-q", "--window=0", &made]);
    let pack = cli::run_with_stdin(&pack, list.as_bytes(), CREATE_TIMEOUT).expect("git should run");
    assert!(pack.success(), "{}", pack.stderr);
    let made = format!("{made}-{}", pack.stdout_trimmed());
    let index = std::fs::read(format!("{made}.idx")).expect("read the index of the pack");
    let count = objects.len();
    let column = |at: usize, len: usize| index[at..at + count * len].chunks(len);
    let mut rows: Vec<(Vec<u8>, &[u8], &[u8])> = column(NAMES, 20)
        .zip(column(NAMES + count * 20, 4))
        .zip(column(NAMES + count * 24, 4))
        .map(|((oid, sum), at)| {
            let called = objects.iter().find(|(_, real)| oid_bytes(real) == oid);
            (oid_bytes(called.expect("a packed object").0), sum, at)
        })
        .collect();
    rows.sort();
    let mut forged = index[..8].to_vec();
    for first in 0..=u8::MAX {
        let up_to = rows.iter().filter(|(oid, ..)| oid[0] <= first).count();
        forged.extend(u32::try_from(up_to).expect("a few objects").to_be_bytes());
    }
    forged.extend(rows.iter().flat_map(|(oid, ..)| oid));
    forged.extend(rows.iter().flat_map(|(_, sum, _)| *sum));
    forged.extend(rows.iter().flat_map(|(.., at)| *at));
    forged.extend(&index[NAMES + count * 28..]);
    let bytes = std::fs::read(format!("{made}.pack")).expect("read the pack");
    let name = packs.join(format!("pack-{:032x}00000000", Uuid::new_v4().as_u128()));
    for (end, bytes) in [("pack", bytes), ("idx", forged)] {
        let path = name.with_extension(end);
        std::fs::write(&path, bytes).expect("write the pack");
        let file = std::fs::File::options().write(true).open(&path);
        file.and_then(|file| file.set_modified(SystemTime::now() - age))
            .expect("make the pack older");
    }
}

/// Makes `link` a link to the directory `target`: a symbolic link, or on
/// Windows a junction, which needs no privilege.
#[track_caller]
pub(crate) fn link_dir(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("make the link");
    #[cfg(windows)]
    {
        // `mklink` takes no verbatim path, which is what `canonicalize` gives, and
        // reads a `/` as the start of a switch.
        let plain = |path: &Path| {
            let path = path.display().to_string().replace('/', r"\");
            path.strip_prefix(r"\\?\")
                .map_or(path.clone(), str::to_owned)
        };
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &plain(link), &plain(target)])
            .output()
            .expect("run mklink");
        assert!(
            made.status.success(),
            "mklink failed: {}",
            String::from_utf8_lossy(&made.stderr)
        );
    }
}

/// Writes `contents` to `dir/rel`, creating parent directories.
#[track_caller]
pub(crate) fn write_file(dir: &Path, rel: &str, contents: &str) {
    let path = dir.join(rel);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("create parent directories");
    }
    std::fs::write(&path, contents).expect("write the fixture file");
}
