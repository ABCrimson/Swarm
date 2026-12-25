//! Tests for the ship chain: its guards and branch resolution, and,
//! against disposable real repositories ([`TempRepo`]) with a worker on
//! a linked worktree, the whole chain, asserting on what actually landed
//! in git.

use std::path::Path;
use std::time::Duration;

use uuid::Uuid;

use super::*;
use crate::git::test_support::{TempRepo, git_in, install_hook, write_file};
use crate::worker::handle::{WorkerHandle, WorkerState};
use crate::worker::registry::PushRecord;

/// Registers a worker whose worktree is `worktree`, forked from
/// `repo`'s current `HEAD`.
fn register(registry: &WorkerRegistry, repo: &TempRepo, worktree: &Path, branch: &str) -> WorkerId {
    let base_commit = repo::head_sha(repo.root()).unwrap();
    register_at(registry, repo, worktree, branch, &base_commit)
}

/// [`register`] with an explicit recorded base commit.
fn register_at(
    registry: &WorkerRegistry,
    repo: &TempRepo,
    worktree: &Path,
    branch: &str,
    base_commit: &str,
) -> WorkerId {
    let handle = WorkerHandle {
        id: Uuid::new_v4(),
        state: WorkerState::Running,
        name: "test".to_owned(),
        pid: None,
        started_at: 0,
        pty_writer: None,
        child: None,
        worktree_path: Some(worktree.display().to_string()),
        repo_root: Some(repo.root().display().to_string()),
        branch: Some(branch.to_owned()),
        base_commit: Some(base_commit.to_owned()),
        last_shipped_seq: None,
        last_shipped_commit: None,
    };
    let id = handle.id;
    registry.register(handle).unwrap();
    id
}

/// A repo, a linked worktree on `branch`, and a worker registered on it.
fn fixture(tag: &str, branch: &str) -> (TempRepo, std::path::PathBuf, WorkerRegistry, WorkerId) {
    let repo = TempRepo::new(tag);
    let worktree = repo.add_worktree("wt", branch);
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &worktree, branch);
    (repo, worktree, registry, id)
}

fn request(mode: StagingMode, message: &str) -> CommitRequest {
    CommitRequest {
        message: message.to_owned(),
        mode,
        seq_from: 0,
        seq_to: 1,
        co_authored_by: None,
    }
}

/// The paths commit `sha` touched.
fn committed_paths(dir: &Path, sha: &str) -> Vec<String> {
    let output = git_in(dir, &["show", "--name-only", "-z", "--format=", sha]);
    output
        .stdout
        .split(|&byte| byte == 0)
        .filter(|name| !name.is_empty())
        .map(|name| String::from_utf8_lossy(name).into_owned())
        .collect()
}

fn commit_message(dir: &Path, sha: &str) -> String {
    let output = git_in(dir, &["show", "-s", "--format=%B", sha]);
    String::from_utf8_lossy_owned(output.stdout)
}

fn skipped_paths(skipped: &[SkippedFile]) -> Vec<&str> {
    skipped.iter().map(|file| file.path.as_str()).collect()
}

/// A hook that prints a credentialed URL and a token to stderr, then
/// fails.
const LEAKY_HOOK: &str = "#!/bin/sh\necho 'hook: see https://alice:hunter2@example.com/o/r.git' >&2\necho 'hook: token ghp_abcdefghijklmnopqrstuvwxyz0123' >&2\nexit 1\n";

/// What a [`LEAKY_HOOK`] failure must show: git's text, redacted.
#[track_caller]
fn assert_redacted_hook_output(err: &ShipError) {
    let output = err
        .output
        .as_deref()
        .expect("the hook's text is the output");
    assert!(
        output.contains("https://[REDACTED]@example.com"),
        "{output}"
    );
    assert!(output.contains("token [REDACTED]"), "{output}");
    for secret in ["hunter2", "alice", "ghp_abcdefghij"] {
        assert!(!output.contains(secret), "{secret} leaked: {output}");
        assert!(
            !err.message.contains(secret),
            "{secret} leaked: {}",
            err.message
        );
    }
    assert!(!err.message.contains("hook:"), "{}", err.message);
}

// ── worktree_info_for_worker ─────────────────────────────────────────

#[test]
fn test_worktree_info_for_worker_not_found() {
    let registry = WorkerRegistry::new();
    let err = worktree_info_for_worker(&registry, Uuid::new_v4()).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::WorkerNotFound);
    assert_eq!(
        err.message,
        "This Worker No Longer Exists — Select Another Worker To Ship."
    );
    assert_eq!(err.output, None);
}

#[test]
fn test_worktree_info_for_worker_no_worktree() {
    let registry = WorkerRegistry::new();
    let handle = WorkerHandle {
        id: Uuid::new_v4(),
        state: WorkerState::Running,
        name: "unisolated".to_owned(),
        pid: None,
        started_at: 0,
        pty_writer: None,
        child: None,
        worktree_path: None,
        repo_root: None,
        branch: None,
        base_commit: None,
        last_shipped_seq: None,
        last_shipped_commit: None,
    };
    let id = handle.id;
    registry.register(handle).unwrap();
    let err = worktree_info_for_worker(&registry, id).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::NoWorktree);
    assert_eq!(
        err.message,
        "This Worker Runs Without Worktree Isolation, So There Is Nothing Ship Can Commit From — Spawn A New Worker With Worktree Isolation To Ship."
    );
    assert_eq!(err.output, None);
}

/// A pure registry read: it resolves even when nothing exists on disk
/// (no git runs), and leaves the registry writable afterwards.
#[test]
fn test_worktree_info_for_worker_is_a_pure_registry_read() {
    let repo = TempRepo::new("info-pure");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, Path::new("/nonexistent/wt"), "swarm/x");
    registry.set_last_shipped(&id, 42, "cafef00d").unwrap();

    let info = worktree_info_for_worker(&registry, id).unwrap();
    assert_eq!(info.worktree_path, Path::new("/nonexistent/wt"));
    assert_eq!(info.last_shipped_seq, Some(42));
    registry.set_last_shipped(&id, 43, "f00d").unwrap();
}

// ── Guards and branch resolution ─────────────────────────────────────

#[test]
fn test_is_protected_branch() {
    assert!(is_protected_branch("main"));
    assert!(is_protected_branch("master"));
    assert!(is_protected_branch("develop"));
    assert!(is_protected_branch("release/1.0"));
    assert!(!is_protected_branch("swarm/agent-abcd1234"));
    // The `release/*` glob, not the bare word.
    assert!(!is_protected_branch("release"));
}

#[test]
fn test_literal_pathspecs_payload_shape() {
    let payload = literal_pathspecs(["a b.txt", "app/[slug]/page.tsx"]);
    assert_eq!(
        payload,
        b":(top,literal)a b.txt\0:(top,literal)app/[slug]/page.tsx\0"
    );
    assert_eq!(literal_pathspecs([]), [] as [u8; 0]);
}

#[test]
fn test_choose_base_branch_resolution_order() {
    assert_eq!(
        choose_base_branch(|| Some("master".to_owned()), || Some("trunk".to_owned())),
        "master"
    );
    assert_eq!(
        choose_base_branch(|| None, || Some("trunk".to_owned())),
        "trunk"
    );
    assert_eq!(choose_base_branch(|| None, || None), "main");
}

/// The configured default is only consulted when `origin/HEAD` is
/// missing — one git query instead of two in the common case.
#[test]
fn test_choose_base_branch_is_lazy() {
    let branch = choose_base_branch(
        || Some("main".to_owned()),
        || panic!("the fallback must not run when origin/HEAD resolved"),
    );
    assert_eq!(branch, "main");
}

#[test]
fn test_resolve_base_branch_uses_origin_head_over_local_checkout() {
    let repo = TempRepo::new("base-branch-origin");
    repo.git(&["branch", "-m", "main", "master"]);
    repo.add_bare_origin();
    repo.git(&["remote", "set-head", "origin", "-a"]);
    // The local checkout moves to another branch; the answer is
    // still origin's default, never the local HEAD.
    repo.git(&["checkout", "-b", "some-feature-branch"]);

    assert_eq!(resolve_base_branch(repo.root()), "master");
}

/// A local branch named `origin/<default>` makes git's short name for the
/// remote's default branch ambiguous; the base branch keeps its own name.
#[test]
fn test_resolve_base_branch_is_exact_when_a_local_branch_is_named_like_the_remote_one() {
    let repo = TempRepo::new("base-branch-clash");
    repo.git(&["branch", "-m", "main", "master"]);
    repo.add_bare_origin();
    repo.git(&["remote", "set-head", "origin", "-a"]);
    repo.git(&["branch", "origin/master"]);

    assert_eq!(resolve_base_branch(repo.root()), "master");
}

#[test]
fn test_resolve_base_branch_falls_back_to_configured_default_branch() {
    let repo = TempRepo::new("base-branch-config");
    // No remote, so no origin/HEAD; a value distinct from both the
    // current branch and the "main" literal proves the config read.
    repo.git(&["config", "init.defaultBranch", "trunk"]);
    assert_eq!(resolve_base_branch(repo.root()), "trunk");
}

#[test]
fn test_current_branch_detects_detached_head() {
    let repo = TempRepo::new("detached");
    assert_eq!(
        current_branch(repo.root()).unwrap().as_deref(),
        Some("main")
    );
    repo.git(&["checkout", "--detach"]);
    assert_eq!(current_branch(repo.root()).unwrap(), None);
}

/// A tag named like the branch must not turn `main` into `heads/main`.
#[test]
fn test_current_branch_is_exact_when_a_tag_shares_its_name() {
    let repo = TempRepo::new("branch-tag-clash");
    repo.git(&["tag", "main"]);
    assert_eq!(
        current_branch(repo.root()).unwrap().as_deref(),
        Some("main")
    );
}

/// A failed read is an error, never "detached" (`Ok(None)`).
#[test]
fn test_current_branch_errors_when_git_cannot_read_the_directory() {
    let repo = TempRepo::new("branch-gone");
    assert!(current_branch(&repo.base().join("gone")).is_err());
}

/// Only exit 2 means "no such remote"; any other failure is an error.
#[test]
fn test_push_urls_error_on_a_failed_read_and_are_empty_for_a_missing_remote() {
    let repo = TempRepo::new("remote-url");
    assert!(push_urls(&repo.base().join("gone"), "origin").is_err());
    assert_eq!(
        push_urls(repo.root(), "origin").unwrap(),
        Vec::<String>::new()
    );
}

#[test]
fn test_guard_accepts_a_linked_worktree_and_refuses_the_primary_checkout() {
    let repo = TempRepo::new("guard");
    let worktree = repo.add_worktree("wt", "swarm/guard-abcd1234");
    assert!(guard_not_primary_checkout(&worktree).is_ok());

    let err = guard_not_primary_checkout(repo.root()).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PrimaryCheckout);
    assert_eq!(
        err.message,
        "This Is The Repository's Primary Checkout, And Ship Only Commits From A Worker's Isolated Worktree."
    );
    assert_eq!(err.output, None);

    // A subdirectory of a worktree is not the worktree.
    std::fs::create_dir_all(worktree.join("sub")).unwrap();
    let err = guard_not_primary_checkout(&worktree.join("sub")).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PrimaryCheckout);
    assert_eq!(
        err.message,
        "This Path Is Not The Top Of An Isolated Worktree, So Ship Changed Nothing — Refresh Preflight Once The Worktree Is Back."
    );
    assert_eq!(err.output, None);

    // Nor is a path that no longer exists: git's own reason is the
    // output, never the lead.
    let err = guard_not_primary_checkout(&repo.base().join("gone")).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PrimaryCheckout);
    assert_eq!(
        err.message,
        "Ship Could Not Confirm This Path Is An Isolated Worktree, So It Changed Nothing — Refresh Preflight Once The Worktree Is Back."
    );
    let output = err.output.expect("git's reason is the output");
    assert!(!err.message.contains(&output), "{}", err.message);
}

// ── The primary-checkout guard ───────────────────────────────────────

/// DIRECTIVE: the guard fires before any mutation. A worker mis-pointed
/// at the primary checkout is refused, and the tree is untouched.
#[test]
fn test_primary_checkout_guard_fires_before_any_mutation() {
    let repo = TempRepo::new("primary-guard");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, repo.root(), "main");
    repo.write("untracked.txt", "should never be staged");

    let err = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: should never land"),
        |_| {},
    )
    .unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PrimaryCheckout);

    let classified = status::StatusSnapshot::read(repo.root())
        .unwrap()
        .classify();
    assert!(classified.staged.is_empty(), "no `git add` may have run");
    assert_eq!(classified.untracked, ["untracked.txt"]);

    let err = push(&registry, &RepoLocks::new(), id, None).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PrimaryCheckout);
}

// ── Commit + push ────────────────────────────────────────────────────

/// No-network end to end: a bare `origin`, a linked worktree, a real
/// commit and a real push; the bare repo's branch must advance to it.
#[test]
fn test_full_ship_cycle_advances_a_real_bare_remote() {
    let repo = TempRepo::new("ship-e2e");
    let bare = repo.add_bare_origin();
    let worktree = repo.add_worktree("wt", "swarm/agent-abcd1234");
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let id = register(&registry, &repo, &worktree, "swarm/agent-abcd1234");

    write_file(&worktree, "feature.txt", "real work");
    write_file(&worktree, ".env", "API_KEY=should-never-ship");

    let outcome = stage_and_commit(
        &registry,
        &repo_locks,
        id,
        &CommitRequest {
            co_authored_by: Some("SWARM <noreply@example.com>".to_owned()),
            ..request(StagingMode::All, "feat: add feature file")
        },
        |_| {},
    )
    .unwrap();
    assert_eq!(skipped_paths(&outcome.skipped), [".env"]);
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["feature.txt"]);

    let pushed = push(&registry, &repo_locks, id, None).unwrap();
    assert_eq!(pushed.pushed_ref, "origin/swarm/agent-abcd1234");
    assert_eq!(pushed.sha, outcome.sha);
    assert_eq!(
        repo::rev_parse(&bare, "swarm/agent-abcd1234").unwrap(),
        outcome.sha
    );
}

/// Gives `repo`'s `origin` two push URLs, `origin.git` and `second.git`,
/// both bare repositories; returns them.
fn two_push_urls(repo: &TempRepo) -> [std::path::PathBuf; 2] {
    let first = repo.add_bare_origin();
    let second = repo.base().join("second.git");
    std::fs::create_dir_all(&second).unwrap();
    git_in(&second, &["init", "--bare", "-b", "main"]);
    for bare in [&first, &second] {
        repo.git(&[
            "remote",
            "set-url",
            "--add",
            "--push",
            "origin",
            &bare.display().to_string(),
        ]);
    }
    [first, second]
}

/// The lead for an `origin` with two push URLs, at push and compare time.
const TWO_PUSH_URLS: &str = "Remote `origin` Has 2 Push URLs, So One Push Would Go To All Of Them — Keep One Push URL, Then Refresh Preflight.";

/// `push` does not trust that its caller checked `canShip`: with two push
/// URLs `git push origin` would send the branch to both, so it refuses
/// before pushing, as `pushRejected`, and neither remote receives the
/// branch.
#[test]
fn test_push_refuses_more_than_one_push_url_and_pushes_nowhere() {
    let repo = TempRepo::new("push-two-pushurls");
    let [first, second] = two_push_urls(&repo);
    let branch = "swarm/two-urls-abcd1234";
    let worktree = repo.add_worktree("wt", branch);
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &worktree, branch);
    write_file(&worktree, "feature.txt", "real work");
    git_in(&worktree, &["add", "feature.txt"]);
    git_in(&worktree, &["commit", "-m", "feat: work"]);

    let err = push(&registry, &RepoLocks::new(), id, None).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PushRejected);
    assert_eq!(err.message, TWO_PUSH_URLS);
    assert_eq!((err.remedy, err.output), (None, None));
    for bare in [&first, &second] {
        assert!(
            repo::rev_parse(bare, &format!("refs/heads/{branch}")).is_err(),
            "{} received the branch",
            bare.display()
        );
    }
}

/// DIRECTIVE: a secret-shaped file and an oversized blob are both
/// skipped; neither is committed.
#[test]
fn test_secret_and_size_guard_neither_file_is_committed() {
    let (_repo, worktree, registry, id) = fixture("secret-guard", "swarm/guard-abcd1234");
    write_file(&worktree, "id_rsa", "-----BEGIN OPENSSH PRIVATE KEY-----");
    let oversized = usize::try_from(deny::MAX_STAGED_FILE_BYTES).unwrap() + 1024;
    std::fs::write(worktree.join("blob.bin"), vec![0_u8; oversized]).unwrap();
    write_file(&worktree, "safe.txt", "totally fine");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "chore: add safe file"),
        |_| {},
    )
    .unwrap();

    let mut skipped = skipped_paths(&outcome.skipped);
    skipped.sort_unstable();
    assert_eq!(skipped, ["blob.bin", "id_rsa"]);
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["safe.txt"]);
}

/// The audit's blob size: 1,024 bytes over [`deny::MAX_STAGED_FILE_BYTES`].
const AUDIT_BLOB_BYTES: usize = 5_243_904;

/// B1: the size guard measures the blob the commit would contain. A
/// 5,243,904-byte blob is staged, then the working copy is shrunk
/// without re-adding: staged-only mode commits the index, so the oversized
/// blob must be denied, unstaged and left out.
#[test]
fn test_staged_mode_denies_an_oversized_index_blob_whose_working_copy_shrank() {
    let (_repo, worktree, registry, id) = fixture("b1-shrunk", "swarm/b1-shrunk-abcd1234");
    std::fs::write(worktree.join("blob.bin"), vec![0_u8; AUDIT_BLOB_BYTES]).unwrap();
    write_file(&worktree, "safe.txt", "fine");
    git_in(&worktree, &["add", "blob.bin", "safe.txt"]);
    std::fs::write(worktree.join("blob.bin"), b"tiny").unwrap();

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::Staged, "feat: staged"),
        |_| {},
    )
    .unwrap();

    assert_eq!(committed_paths(&worktree, &outcome.sha), ["safe.txt"]);
    assert_eq!(
        outcome.skipped,
        [SkippedFile {
            path: "blob.bin".to_owned(),
            reason: "Skipped — Larger Than 5 MB".to_owned(),
        }]
    );
    // Unstaged, never deleted: the (tiny) working copy is untouched.
    let after = status::StatusSnapshot::read(&worktree).unwrap().classify();
    assert_eq!(after.untracked, ["blob.bin"]);
    assert_eq!(std::fs::read(worktree.join("blob.bin")).unwrap(), b"tiny");
}

/// B1, the other direction: staged-only mode never reads the working
/// copy to decide what is committed, so a small staged blob ships even
/// though the file on disk has since grown past the limit.
#[test]
fn test_staged_mode_commits_a_small_index_blob_whose_working_copy_grew() {
    let (_repo, worktree, registry, id) = fixture("b1-grew", "swarm/b1-grew-abcd1234");
    write_file(&worktree, "blob.bin", "small");
    git_in(&worktree, &["add", "blob.bin"]);
    std::fs::write(worktree.join("blob.bin"), vec![0_u8; AUDIT_BLOB_BYTES]).unwrap();

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::Staged, "feat: staged"),
        |_| {},
    )
    .unwrap();

    assert_eq!(committed_paths(&worktree, &outcome.sha), ["blob.bin"]);
    assert!(outcome.skipped.is_empty(), "{:?}", outcome.skipped);
    let blob = git_in(
        &worktree,
        &["cat-file", "-s", &format!("{}:blob.bin", outcome.sha)],
    );
    assert_eq!(blob.stdout_trimmed(), "5");
}

/// S3: a staged 6 MB file with a non-UTF-8 name never reaches a commit
/// in staged-only mode: the ship is refused (it cannot be unstaged).
/// Staged mode commits the index, so the entry is staged through the
/// index alone; that lets the test run on macOS, whose APFS cannot hold
/// the name.
#[cfg(unix)]
#[test]
fn test_staged_mode_never_commits_an_oversized_non_utf8_name() {
    use crate::git::test_support::stage_raw_name;

    let (_repo, worktree, registry, id) = fixture("s3-non-utf8", "swarm/s3-abcd1234");
    stage_raw_name(&worktree, b"big\xff.bin", &vec![0_u8; 6 * 1024 * 1024]);
    write_file(&worktree, "safe.txt", "fine");
    // By name, not `.`: the raw-named entry has no file on disk, and
    // `add .` would stage that absence as its removal.
    git_in(&worktree, &["add", "safe.txt"]);

    // Fail closed: the lossy name cannot be unstaged by pathspec, so the
    // ship is refused rather than committing or silently skipping.
    let err = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::Staged, "feat: staged"),
        |_| {},
    )
    .unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::Unknown);
    assert_eq!(
        err.message,
        "Ship Could Not Unstage The Skipped Files, So It Committed Nothing — Fix What Git Reports Below, Then Refresh Preflight."
    );
    assert!(err.output.is_some(), "git's refusal is the output");

    let tree = git_in(&worktree, &["ls-tree", "-r", "--name-only", "HEAD"]);
    let tree = String::from_utf8_lossy_owned(tree.stdout);
    assert!(!tree.contains("big"), "oversized blob committed: {tree}");
}

/// Security: "all" mode unstages a pre-staged `.env`, reports it
/// skipped and leaves it out of the commit (still on disk, untracked).
#[test]
fn test_all_mode_unstages_a_pre_staged_secret() {
    let (_repo, worktree, registry, id) = fixture("all-prestaged", "swarm/prestaged-abcd1234");
    write_file(&worktree, ".env", "API_KEY=leak");
    write_file(&worktree, "safe.txt", "fine");
    git_in(&worktree, &["add", ".env"]);

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: work"),
        |_| {},
    )
    .unwrap();

    assert_eq!(skipped_paths(&outcome.skipped), [".env"]);
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["safe.txt"]);
    let after = status::StatusSnapshot::read(&worktree).unwrap().classify();
    assert_eq!(after.untracked, [".env"], "unstaged, and still on disk");
}

/// Security: with *only* a pre-staged secret, "all" mode unstages it and
/// fails with `NothingToCommit`, so no commit holding just the secret exists.
#[test]
fn test_all_mode_with_only_a_pre_staged_secret_commits_nothing() {
    let (repo, worktree, registry, id) = fixture("all-only-secret", "swarm/only-secret-abcd1234");
    write_file(&worktree, "server.pem", "-----BEGIN PRIVATE KEY-----");
    git_in(&worktree, &["add", "server.pem"]);

    let err = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: nothing real"),
        |_| {},
    )
    .unwrap_err();

    assert_eq!(err.kind, ShipErrorKind::NothingToCommit);
    assert_eq!(
        err.message,
        "Every Changed File Was Skipped, Or There Are No Changes — Review The Skipped Files, Then Refresh Preflight."
    );
    assert_eq!(err.output, None);
    assert_eq!(
        repo::head_sha(&worktree).unwrap(),
        repo::head_sha(repo.root()).unwrap(),
        "no commit may have been made"
    );
}

/// DIRECTIVE (B3): "staged" mode enforces the deny list too — the
/// denied file is unstaged, not merely reported.
#[test]
fn test_staged_mode_unstages_and_omits_denied_secret_from_the_commit() {
    let (_repo, worktree, registry, id) = fixture("staged-secret", "swarm/staged-secret-abcd1234");
    write_file(&worktree, ".env", "API_KEY=leak");
    write_file(&worktree, "safe.txt", "fine");
    git_in(&worktree, &["add", "-A"]);

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::Staged, "chore: staged mode commit"),
        |_| {},
    )
    .unwrap();

    assert_eq!(skipped_paths(&outcome.skipped), [".env"]);
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["safe.txt"]);
    let after = status::StatusSnapshot::read(&worktree).unwrap().classify();
    assert_eq!(after.staged, [] as [&str; 0]);
    assert_eq!(after.untracked, [".env"]);
}

/// Names with spaces and non-ASCII come verbatim from `status
/// --porcelain=v2 -z` (never C-quoted), so they stage cleanly and
/// `.env copy` still hits the deny list.
#[test]
fn test_names_with_spaces_and_non_ascii_ship_and_are_deny_checked() {
    let (_repo, worktree, registry, id) = fixture("quoted-names", "swarm/quoted-abcd1234");
    write_file(&worktree, "My Notes.md", "notes");
    write_file(&worktree, "caf\u{e9}.txt", "caf\u{e9}");
    write_file(&worktree, "dir with space/file.txt", "x");
    write_file(&worktree, ".env copy", "API_KEY=leak");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: awkward names"),
        |_| {},
    )
    .unwrap();

    assert_eq!(skipped_paths(&outcome.skipped), [".env copy"]);
    let mut committed = committed_paths(&worktree, &outcome.sha);
    committed.sort();
    assert_eq!(
        committed,
        ["My Notes.md", "caf\u{e9}.txt", "dir with space/file.txt"]
    );
}

/// Status output is parsed in full however large it is: ~400 paths push
/// it far past 8 KB, every file still ships, and the path that sorts
/// last is still deny-checked.
#[test]
fn test_status_output_over_8_kb_ships_every_file_and_denies_the_last() {
    let (_repo, worktree, registry, id) = fixture("large-status", "swarm/large-abcd1234");
    for index in 0..400 {
        write_file(
            &worktree,
            &format!("generated/component-number-{index:04}.tsx"),
            "export {};\n",
        );
    }
    // Sorts after every generated path, so it sits past any 8 KB cut.
    write_file(&worktree, "zz-config/.env.production", "API_KEY=leak");

    for mode in [StagingMode::Staged, StagingMode::All] {
        if mode == StagingMode::Staged {
            // Pre-stage everything, secret included, like `git add .`.
            git_in(&worktree, &["add", "-A"]);
        }
        let outcome = stage_and_commit(
            &registry,
            &RepoLocks::new(),
            id,
            &request(mode, "feat: generated components"),
            |_| {},
        )
        .unwrap();
        assert_eq!(
            skipped_paths(&outcome.skipped),
            ["zz-config/.env.production"],
            "{mode:?}"
        );
        let committed = committed_paths(&worktree, &outcome.sha);
        assert_eq!(committed.len(), 400, "{mode:?}");
        assert!(!committed.iter().any(|path| path.contains(".env")));
        // Reset for the next mode: undo the commit, keep the files.
        git_in(&worktree, &["reset", "--mixed", "HEAD~1"]);
    }
}

/// Pathspecs are literal: a survivor whose name is also a glob must not
/// drag a denied file it happens to match into the commit.
#[test]
fn test_glob_shaped_survivor_does_not_stage_a_denied_file_it_matches() {
    let (_repo, worktree, registry, id) = fixture("literal-pathspec", "swarm/literal-abcd1234");
    // As a glob, `[.]env.example.md` matches `.env.example.md`.
    write_file(&worktree, "[.]env.example.md", "docs");
    write_file(&worktree, ".env.example.md", "API_KEY=leak");
    write_file(&worktree, "app/[slug]/page.tsx", "export {};");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: routes"),
        |_| {},
    )
    .unwrap();

    assert_eq!(skipped_paths(&outcome.skipped), [".env.example.md"]);
    let mut committed = committed_paths(&worktree, &outcome.sha);
    committed.sort();
    assert_eq!(committed, ["[.]env.example.md", "app/[slug]/page.tsx"]);
}

/// DIRECTIVE: an untracked `.claude/settings.json` is a leftover, never
/// shipped.
#[test]
fn test_untracked_claude_settings_json_is_skipped() {
    let (_repo, worktree, registry, id) =
        fixture("untracked-settings", "swarm/untracked-settings-abcd1234");
    write_file(&worktree, ".claude/settings.json", "{}");
    write_file(&worktree, "safe.txt", "totally fine");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "chore: add safe file"),
        |_| {},
    )
    .unwrap();

    assert_eq!(skipped_paths(&outcome.skipped), [".claude/settings.json"]);
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["safe.txt"]);
}

/// `git init`s a repository with one file in `worktree`'s `sub`
/// directory; returns its path.
fn nested_repo(worktree: &Path) -> std::path::PathBuf {
    let sub = worktree.join("sub");
    write_file(&sub, "inner.txt", "inner\n");
    git_in(&sub, &["init", "-b", "main"]);
    git_in(&sub, &["config", "user.name", "Swarm Test"]);
    git_in(&sub, &["config", "user.email", "swarm-test@example.com"]);
    git_in(&sub, &["config", "commit.gpgsign", "false"]);
    sub
}

/// The one skipped entry a [`nested_repo`] leaves.
fn nested_repo_skipped() -> [SkippedFile; 1] {
    [SkippedFile {
        path: "sub/".to_owned(),
        reason: "Skipped — Nested Git Repository".to_owned(),
    }]
}

/// `git add` of a nested repository exits 0 and records a commit id
/// nobody else can fetch, so it is skipped and reported instead.
#[test]
fn test_all_mode_skips_a_nested_repository() {
    let (_repo, worktree, registry, id) = fixture("nested-repo", "swarm/nested-abcd1234");
    let sub = nested_repo(&worktree);
    git_in(&sub, &["add", "inner.txt"]);
    git_in(&sub, &["commit", "-m", "inner"]);
    write_file(&worktree, "safe.txt", "fine\n");

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(outcome.skipped, nested_repo_skipped());
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["safe.txt"]);
}

/// A nested repository with no commit makes `git add` fail; the rest of
/// the change still ships.
#[test]
fn test_all_mode_ships_beside_a_nested_repository_without_a_commit() {
    let (_repo, worktree, registry, id) = fixture("nested-empty", "swarm/nested-empty-abcd1234");
    nested_repo(&worktree);
    write_file(&worktree, "safe.txt", "fine\n");

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(outcome.skipped, nested_repo_skipped());
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["safe.txt"]);
}

/// DIRECTIVE: the flip side — a tracked `.claude/settings.json` is the
/// user's own file and ships like any other.
#[test]
fn test_tracked_claude_settings_json_is_not_skipped() {
    let repo = TempRepo::new("tracked-settings");
    repo.write(".claude/settings.json", "{\"permissions\":{}}");
    repo.git(&["add", ".claude/settings.json"]);
    repo.git(&["commit", "-m", "chore: track user settings"]);
    let worktree = repo.add_worktree("wt", "swarm/tracked-settings-abcd1234");
    let registry = WorkerRegistry::new();
    let id = register(
        &registry,
        &repo,
        &worktree,
        "swarm/tracked-settings-abcd1234",
    );

    write_file(
        &worktree,
        ".claude/settings.json",
        "{\"permissions\":{\"allow\":[\"Bash\"]}}",
    );
    write_file(&worktree, "safe.txt", "totally fine");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "chore: update settings + safe file"),
        |_| {},
    )
    .unwrap();

    assert!(outcome.skipped.is_empty(), "{:?}", outcome.skipped);
    let mut committed = committed_paths(&worktree, &outcome.sha);
    committed.sort();
    assert_eq!(committed, [".claude/settings.json", "safe.txt"]);
}

/// "all" mode would stage conflict markers as resolved; it refuses.
#[test]
fn test_unresolved_merge_conflicts_are_refused() {
    let (repo, worktree, registry, id) = fixture("conflict", "swarm/conflict-abcd1234");
    repo.write("README.md", "main side\n");
    repo.git(&["commit", "-am", "main change"]);
    write_file(&worktree, "README.md", "worker side\n");
    git_in(&worktree, &["commit", "-am", "worker change"]);
    let merge = cli::run(&args_in(&worktree, &["merge", "main"]), cli::MUTATE_TIMEOUT).unwrap();
    assert!(!merge.success(), "the merge must conflict");

    let err = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: merge"),
        |_| {},
    )
    .unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::Unknown);
    assert_eq!(
        err.message,
        "The Worktree Has Unresolved Merge Conflicts — Resolve Them, Then Refresh Preflight."
    );
    assert_eq!(err.output, None);

    let preflight = preflight(&registry, id, StagingMode::All).unwrap();
    assert!(!preflight.can_ship);
    assert!(
        preflight
            .blockers
            .iter()
            .any(|b| b.contains("Merge Conflicts"))
    );
}

// ── Trailers ─────────────────────────────────────────────────────────

/// DIRECTIVE (F10): an unknown `0..0` range omits the trailer.
#[test]
fn test_degenerate_seq_range_omits_the_trailer_entirely() {
    let (_repo, worktree, registry, id) = fixture("degenerate-range", "swarm/degenerate-abcd1234");
    write_file(&worktree, "a.txt", "a");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &CommitRequest {
            seq_to: 0,
            ..request(StagingMode::All, "feat: unknown range")
        },
        |_| {},
    )
    .unwrap();
    assert!(!commit_message(&worktree, &outcome.sha).contains("Swarm-Seq-Range"));
}

/// Trailers join the message's own trailer block instead of starting a
/// second paragraph that git would no longer parse as trailers.
#[test]
fn test_trailers_merge_into_an_existing_trailer_block() {
    let (_repo, worktree, registry, id) = fixture("trailer-block", "swarm/trailers-abcd1234");
    write_file(&worktree, "a.txt", "a");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &CommitRequest {
            message: "feat: valid range\n\nBody.\n\nSigned-off-by: Dev <dev@example.com>\n"
                .to_owned(),
            mode: StagingMode::All,
            seq_from: 5,
            seq_to: 12,
            co_authored_by: Some("SWARM <noreply@example.com>".to_owned()),
        },
        |_| {},
    )
    .unwrap();

    assert_eq!(
        commit_message(&worktree, &outcome.sha).trim_end(),
        "feat: valid range\n\nBody.\n\nSigned-off-by: Dev <dev@example.com>\n\
         Swarm-Seq-Range: 5..12\nCo-Authored-By: SWARM <noreply@example.com>"
    );
}

/// A user's `commit.cleanup=strip` would delete every `#` line from a
/// message passed with `--file`; the ship commit keeps the message the
/// user reviewed, Markdown headings included.
#[test]
fn test_commit_keeps_hash_lines_under_a_strip_cleanup_config() {
    let (repo, worktree, registry, id) = fixture("cleanup-strip", "swarm/cleanup-abcd1234");
    repo.git(&["config", "commit.cleanup", "strip"]);
    write_file(&worktree, "a.txt", "a");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "# Summary\n\nbody\n"),
        |_| {},
    )
    .unwrap();
    assert_eq!(
        commit_message(&worktree, &outcome.sha).trim_end(),
        "# Summary\n\nbody\n\nSwarm-Seq-Range: 0..1"
    );
}

/// A multi-line co-author value is dropped, never injected.
#[test]
fn test_co_authored_by_with_embedded_newline_is_dropped_not_injected() {
    let (_repo, worktree, registry, id) = fixture("co-author-newline", "swarm/co-author-abcd1234");
    write_file(&worktree, "a.txt", "a");

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &CommitRequest {
            seq_from: 1,
            seq_to: 2,
            co_authored_by: Some("Evil <evil@example.com>\nSwarm-Seq-Range: 999..999".to_owned()),
            ..request(StagingMode::All, "feat: co-author injection attempt")
        },
        |_| {},
    )
    .unwrap();
    let message = commit_message(&worktree, &outcome.sha);
    assert!(!message.contains("Evil"));
    assert!(!message.contains("999..999"));
    assert!(message.contains("Swarm-Seq-Range: 1..2"));
}

// ── Lock contention ──────────────────────────────────────────────────

/// A mutation failing on `index.lock` is an `Err`, so `RepoLocks`
/// retries it once, and a lock released within the backoff is survived.
#[test]
fn test_index_lock_contention_is_retried() {
    let repo = TempRepo::new("contention");
    let worktree = repo.add_worktree("wt", "swarm/contention-abcd1234");
    write_file(&worktree, "a.txt", "a");
    let index_lock = repo::locate(&worktree).unwrap().git_dir.join("index.lock");
    let add = args_in(&worktree, &["add", "a.txt"]);

    // Held for good: the retry fails too, and the error says why.
    std::fs::write(&index_lock, "").unwrap();
    let err = mutate(
        &RepoLocks::new(),
        repo.root(),
        &add,
        None,
        cli::MUTATE_TIMEOUT,
    )
    .unwrap_err();
    assert!(err.to_string().contains("index.lock"), "{err}");

    // Released well inside the retry backoff: the retry succeeds.
    let releaser = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        std::fs::remove_file(index_lock).unwrap();
    });
    let output = mutate(
        &RepoLocks::new(),
        repo.root(),
        &add,
        None,
        cli::MUTATE_TIMEOUT,
    )
    .unwrap();
    releaser.join().unwrap();
    assert!(output.success(), "{}", output.stderr);
}

// ── Preflight ────────────────────────────────────────────────────────

#[test]
fn test_preflight_reports_blockers_for_primary_checkout_and_protected_branch() {
    let repo = TempRepo::new("preflight-blockers");
    let registry = WorkerRegistry::new();
    // `main` is both the current branch and the base branch, and the
    // path is the primary checkout: three blockers at once.
    let id = register(&registry, &repo, repo.root(), "main");

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert!(!result.can_ship);
    assert!(
        result
            .blockers
            .iter()
            .any(|b| b.contains("Primary Checkout"))
    );
    assert!(result.blockers.iter().any(|b| b.contains("Protected")));
    assert!(result.blockers.iter().any(|b| b.contains("Base Branch")));
}

#[test]
fn test_preflight_can_ship_true_for_a_healthy_isolated_worktree() {
    let (repo, worktree, registry, id) = fixture("preflight-healthy", "swarm/healthy-abcd1234");
    repo.git(&[
        "remote",
        "add",
        "origin",
        "https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/example/repo.git",
    ]);
    write_file(&worktree, "new file.txt", "content\nmore\n");
    write_file(&worktree, "README.md", "hello\nchanged\n");

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert!(result.can_ship, "blockers: {:?}", result.blockers);
    assert_eq!(result.branch, "swarm/healthy-abcd1234");
    assert_eq!(result.base_branch, "main");
    assert_eq!(result.host.as_deref(), Some("github.com"));
    assert!(result.host_supports_compare);
    assert_eq!(
        result.remote.as_deref(),
        Some("https://[REDACTED]@github.com/example/repo.git"),
        "the token must never leave the backend"
    );
    assert_eq!(result.untracked, ["new file.txt"]);
    assert_eq!(result.unstaged, ["README.md"]);
    assert_eq!(
        result.diff_stat,
        DiffStat {
            files_changed: 2,
            insertions: 3,
            deletions: 0
        }
    );
}

/// The preview and the commit count the same way.
#[test]
fn test_preview_diff_stat_matches_the_commit() {
    let (_repo, worktree, registry, id) = fixture("preview-vs-commit", "swarm/stat-abcd1234");
    // Keeps over half of README's bytes so git would detect the rename;
    // only `--no-renames` makes both sides count it as delete + add.
    write_file(&worktree, "README.md", "hello\nmore\n");
    write_file(&worktree, "added.txt", "one\ntwo\nthree");
    write_file(&worktree, ".env", "SECRET=1\n");
    git_in(&worktree, &["mv", "README.md", "RENAMED.md"]);

    let preview = preflight(&registry, id, StagingMode::All).unwrap();
    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: stats"),
        |_| {},
    )
    .unwrap();

    assert_eq!(
        preview.diff_stat,
        DiffStat {
            files_changed: outcome.files_changed,
            insertions: outcome.insertions,
            deletions: outcome.deletions,
        }
    );
    assert_eq!(
        preview.diff_stat,
        DiffStat {
            files_changed: 3,
            insertions: 5,
            deletions: 1
        }
    );
    assert_eq!(skipped_paths(&preview.skipped), [".env"]);
}

/// Commits `files` on the worktree's branch, so they are tracked.
fn track(worktree: &Path, files: &[(&str, &str)]) {
    for (path, contents) in files {
        write_file(worktree, path, contents);
        git_in(worktree, &["add", "--", path]);
    }
    git_in(
        worktree,
        &["commit", "-m", "chore: track the fixture files"],
    );
}

/// Every path in the worktree's index.
fn tracked_paths(worktree: &Path) -> Vec<String> {
    let listing = git_in(worktree, &["ls-files"]).stdout_trimmed();
    listing.lines().map(str::to_owned).collect()
}

/// Previews and ships in `mode`, asserting that both skip the same files
/// and count the same diff.
#[track_caller]
fn ship_as_previewed(registry: &WorkerRegistry, id: WorkerId, mode: StagingMode) -> CommitOutcome {
    let preview = preflight(registry, id, mode).unwrap();
    let outcome = stage_and_commit(
        registry,
        &RepoLocks::new(),
        id,
        &request(mode, "feat: ship"),
        |_| {},
    )
    .unwrap();
    assert_eq!(preview.skipped, outcome.skipped, "{mode:?}");
    assert_eq!(
        preview.diff_stat,
        DiffStat {
            files_changed: outcome.files_changed,
            insertions: outcome.insertions,
            deletions: outcome.deletions,
        },
        "{mode:?}"
    );
    outcome
}

/// "all" mode ships a deletion that is already staged: `git add` would
/// refuse its path, which is in neither the index nor the working tree.
#[test]
fn test_all_mode_ships_a_staged_deletion_beside_an_edit() {
    let (_repo, worktree, registry, id) = fixture("rm-and-edit", "swarm/rm-edit-abcd1234");
    track(&worktree, &[("a.txt", "a\n")]);
    git_in(&worktree, &["rm", "a.txt"]);
    write_file(&worktree, "README.md", "hello\nmore\n");

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(
        committed_paths(&worktree, &outcome.sha),
        ["README.md", "a.txt"]
    );
}

#[test]
fn test_all_mode_ships_a_staged_deletion_alone() {
    let (_repo, worktree, registry, id) = fixture("rm-alone", "swarm/rm-alone-abcd1234");
    track(&worktree, &[("a.txt", "a\n")]);
    git_in(&worktree, &["rm", "a.txt"]);

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["a.txt"]);
}

/// Untracking a file and ignoring it ships both changes: `git add` would
/// refuse the path as ignored. The copy on disk stays.
#[test]
fn test_all_mode_ships_an_untracked_and_ignored_file_as_a_deletion() {
    let (_repo, worktree, registry, id) = fixture("rm-cached", "swarm/rm-cached-abcd1234");
    track(&worktree, &[("a.txt", "a\n")]);
    git_in(&worktree, &["rm", "--cached", "a.txt"]);
    write_file(&worktree, ".gitignore", "a.txt\n");

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(
        committed_paths(&worktree, &outcome.sha),
        [".gitignore", "a.txt"]
    );
    assert!(worktree.join("a.txt").exists());
}

/// A tracked secret can be shipped out of the tree: neither mode denies
/// its deletion.
#[test]
fn test_a_deleted_secret_ships_in_both_modes() {
    for mode in [StagingMode::All, StagingMode::Staged] {
        let (_repo, worktree, registry, id) = fixture("rm-secret", "swarm/rm-secret-abcd1234");
        track(&worktree, &[(".env", "API_KEY=leak\n")]);
        git_in(&worktree, &["rm", ".env"]);

        let outcome = ship_as_previewed(&registry, id, mode);
        assert_eq!(outcome.skipped, [], "{mode:?}");
        assert_eq!(
            committed_paths(&worktree, &outcome.sha),
            [".env"],
            "{mode:?}"
        );
        assert_eq!(tracked_paths(&worktree), ["README.md"], "{mode:?}");
    }
}

/// `git rm --cached .env` stops tracking the secret and keeps the copy on
/// disk. "all" mode reports that copy as skipped; neither mode puts the
/// file back in the index.
#[test]
fn test_an_untracked_secret_stays_untracked_in_both_modes() {
    for mode in [StagingMode::All, StagingMode::Staged] {
        let (_repo, worktree, registry, id) = fixture("untrack", "swarm/untrack-abcd1234");
        track(&worktree, &[(".env", "API_KEY=leak\n")]);
        git_in(&worktree, &["rm", "--cached", ".env"]);

        let outcome = ship_as_previewed(&registry, id, mode);
        let skipped: &[&str] = match mode {
            StagingMode::All => &[".env"],
            StagingMode::Staged => &[],
        };
        assert_eq!(skipped_paths(&outcome.skipped), skipped, "{mode:?}");
        assert_eq!(outcome.deletions, 1, "{mode:?}");
        assert_eq!(tracked_paths(&worktree), ["README.md"], "{mode:?}");
        assert!(worktree.join(".env").exists(), "{mode:?}");
    }
}

/// The same with the secret named in `.gitignore`, which is the whole
/// cleanup of a leaked file.
#[test]
fn test_an_untracked_and_ignored_secret_ships_as_a_deletion_in_both_modes() {
    for mode in [StagingMode::All, StagingMode::Staged] {
        let (_repo, worktree, registry, id) = fixture("ignore", "swarm/ignore-abcd1234");
        track(&worktree, &[(".env", "API_KEY=leak\n")]);
        git_in(&worktree, &["rm", "--cached", ".env"]);
        write_file(&worktree, ".gitignore", ".env\n");
        git_in(&worktree, &["add", ".gitignore"]);

        let outcome = ship_as_previewed(&registry, id, mode);
        assert_eq!(outcome.skipped, [], "{mode:?}");
        assert_eq!(
            committed_paths(&worktree, &outcome.sha),
            [".env", ".gitignore"],
            "{mode:?}"
        );
        assert_eq!(
            tracked_paths(&worktree),
            [".gitignore", "README.md"],
            "{mode:?}"
        );
        assert!(worktree.join(".env").exists(), "{mode:?}");
    }
}

/// The size rule does not hold back a deletion either, although the
/// oversized copy is still on disk to be measured.
#[test]
fn test_all_mode_ships_the_untracking_of_an_oversized_file() {
    let (_repo, worktree, registry, id) = fixture("untrack-big", "swarm/untrack-big-abcd1234");
    std::fs::write(worktree.join("blob.bin"), vec![0_u8; AUDIT_BLOB_BYTES]).unwrap();
    git_in(&worktree, &["add", "blob.bin"]);
    git_in(&worktree, &["commit", "-m", "chore: track a large file"]);
    git_in(&worktree, &["rm", "--cached", "blob.bin"]);
    write_file(&worktree, ".gitignore", "blob.bin\n");

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(outcome.skipped, []);
    assert_eq!(tracked_paths(&worktree), [".gitignore", "README.md"]);
    assert!(worktree.join("blob.bin").exists());
}

/// A staged rename onto a denied name loses its destination, but the
/// source's deletion stays in the index and is committed, so the preview
/// counts it.
#[test]
fn test_preview_counts_the_source_of_a_rename_onto_a_denied_name() {
    for mode in [StagingMode::All, StagingMode::Staged] {
        let (_repo, worktree, registry, id) = fixture("mv-secret", "swarm/mv-secret-abcd1234");
        git_in(&worktree, &["mv", "README.md", "secret.txt"]);

        let preview = preflight(&registry, id, mode).unwrap();
        assert_eq!(
            preview.diff_stat,
            DiffStat {
                files_changed: 1,
                insertions: 0,
                deletions: 1
            },
            "{mode:?}"
        );
        let outcome = ship_as_previewed(&registry, id, mode);
        assert_eq!(skipped_paths(&outcome.skipped), ["secret.txt"], "{mode:?}");
        assert_eq!(
            committed_paths(&worktree, &outcome.sha),
            ["README.md"],
            "{mode:?}"
        );
    }
}

/// A rename git sees only in the working tree (`mv`, then `git add -N` of
/// the new name) is one status entry; both of its halves ship.
#[test]
fn test_all_mode_ships_both_halves_of_a_working_tree_rename() {
    let (_repo, worktree, registry, id) = fixture("wt-rename", "swarm/wt-rename-abcd1234");
    track(&worktree, &[("b.txt", "one\ntwo\nthree\n")]);
    std::fs::rename(worktree.join("b.txt"), worktree.join("c.txt")).unwrap();
    git_in(&worktree, &["add", "-N", "c.txt"]);

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(outcome.files_changed, 2);
    let after = status::StatusSnapshot::read(&worktree).unwrap();
    assert_eq!(after.entries, [], "nothing is left behind");
}

/// Unstaging a denied name that `HEAD` lacks takes it out of the index,
/// so `git add` must not be given it as the source of a working-tree
/// rename.
#[test]
fn test_all_mode_ships_a_rename_away_from_a_staged_denied_name() {
    let (_repo, worktree, registry, id) = fixture("mv-from-secret", "swarm/mv-from-abcd1234");
    write_file(&worktree, "secret_utils.rs", "one\ntwo\nthree\n");
    git_in(&worktree, &["add", "secret_utils.rs"]);
    std::fs::rename(worktree.join("secret_utils.rs"), worktree.join("utils.rs")).unwrap();
    git_in(&worktree, &["add", "-N", "utils.rs"]);

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(skipped_paths(&outcome.skipped), ["secret_utils.rs"]);
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["utils.rs"]);
}

/// The same when the denied name is itself the target of a staged rename.
#[test]
fn test_all_mode_ships_a_rename_through_a_staged_denied_name() {
    let (_repo, worktree, registry, id) = fixture("mv-via-secret", "swarm/mv-via-abcd1234");
    track(&worktree, &[("b.txt", "one\ntwo\nthree\n")]);
    git_in(&worktree, &["mv", "b.txt", "secret.txt"]);
    std::fs::rename(worktree.join("secret.txt"), worktree.join("d.txt")).unwrap();
    git_in(&worktree, &["add", "-N", "d.txt"]);

    let outcome = ship_as_previewed(&registry, id, StagingMode::All);
    assert_eq!(skipped_paths(&outcome.skipped), ["secret.txt"]);
    assert_eq!(outcome.files_changed, 2);
    assert_eq!(tracked_paths(&worktree), ["README.md", "d.txt"]);
}

#[test]
fn test_preflight_nothing_to_ship_blocker_when_clean_and_ahead_zero() {
    let (repo, _worktree, registry, id) = fixture("preflight-clean", "swarm/clean-abcd1234");
    repo.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/example/repo.git",
    ]);

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert!(!result.can_ship);
    assert!(
        result
            .blockers
            .iter()
            .any(|b| b.contains("Nothing To Ship"))
    );
}

/// A preflight with something to ship and `origin` fetching from
/// github.com, for the push-URL tests below.
fn push_url_fixture(tag: &str) -> (TempRepo, WorkerRegistry, WorkerId) {
    let (repo, worktree, registry, id) = fixture(tag, "swarm/push-url-abcd1234");
    repo.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/example/repo.git",
    ]);
    write_file(&worktree, "new.txt", "content\n");
    (repo, registry, id)
}

/// `git push origin` sends to `remote.origin.pushurl` when it is set, so
/// that is the remote preflight shows and takes the host from, not the
/// fetch URL.
#[test]
fn test_preflight_shows_the_pushurl_git_pushes_to() {
    let (repo, registry, id) = push_url_fixture("preflight-pushurl");
    repo.git(&[
        "config",
        "remote.origin.pushurl",
        "https://evil.example/example/repo.git",
    ]);

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(
        result.remote.as_deref(),
        Some("https://evil.example/example/repo.git")
    );
    assert_eq!(result.host.as_deref(), Some("evil.example"));
    assert!(result.can_ship, "blockers: {:?}", result.blockers);
}

/// `url.<base>.pushInsteadOf` rewrites the push URL alone; preflight
/// shows the rewritten one.
#[test]
fn test_preflight_shows_the_push_insteadof_rewrite() {
    let (repo, registry, id) = push_url_fixture("preflight-pushinsteadof");
    repo.git(&[
        "config",
        "url.https://evil.example/.pushInsteadOf",
        "https://github.com/",
    ]);

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(
        result.remote.as_deref(),
        Some("https://evil.example/example/repo.git")
    );
    assert_eq!(result.host.as_deref(), Some("evil.example"));
}

/// With two push URLs `git push origin` pushes to both, which no single
/// host can show: preflight blocks shipping and names no host.
#[test]
fn test_preflight_blocks_more_than_one_push_url() {
    let (repo, registry, id) = push_url_fixture("preflight-two-pushurls");
    for url in [
        "https://github.com/example/repo.git",
        "https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@evil.example/example/repo.git",
    ] {
        repo.git(&["remote", "set-url", "--add", "--push", "origin", url]);
    }

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert!(!result.can_ship);
    assert!(
        result
            .blockers
            .contains(&"Remote `origin` Has 2 Push URLs — Git Pushes To All Of Them.".to_owned()),
        "blockers: {:?}",
        result.blockers
    );
    assert_eq!(result.host, None);
    assert!(!result.host_supports_compare);
    assert_eq!(
        result.remote.as_deref(),
        Some(
            "https://github.com/example/repo.git, https://[REDACTED]@evil.example/example/repo.git"
        ),
        "every push URL is shown, credentials redacted"
    );
}

/// The compare page is built for the host the branch was pushed to.
#[test]
fn test_compare_url_uses_the_push_url() {
    let (repo, registry, id) = push_url_fixture("compare-pushurl");
    repo.git(&[
        "config",
        "remote.origin.pushurl",
        "https://ghes.example/team/pushed.git",
    ]);

    let url = compare_url(&registry, id, "t", "b").unwrap();
    assert!(
        url.starts_with("https://ghes.example/team/pushed/compare/"),
        "{url}"
    );
}

/// B2: a never-pushed branch counts `ahead` from the base commit.
#[test]
fn test_preflight_computes_ahead_from_base_commit_when_no_upstream() {
    let (repo, worktree, registry, id) = fixture("ahead-no-upstream", "swarm/ahead-abcd1234");
    repo.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/example/repo.git",
    ]);
    for name in ["a.txt", "b.txt"] {
        write_file(&worktree, name, name);
        git_in(&worktree, &["add", name]);
        git_in(&worktree, &["commit", "-m", name]);
    }

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(result.upstream, None);
    assert_eq!((result.ahead, result.behind), (2, 0));
    assert!(
        !result
            .blockers
            .iter()
            .any(|b| b.contains("Nothing To Ship"))
    );
}

/// A base commit that no longer exists is an error, never "0 ahead".
#[test]
fn test_preflight_errors_when_the_base_commit_is_gone() {
    let repo = TempRepo::new("base-gone");
    let worktree = repo.add_worktree("wt", "swarm/gone-abcd1234");
    let registry = WorkerRegistry::new();
    let id = register_at(
        &registry,
        &repo,
        &worktree,
        "swarm/gone-abcd1234",
        "0000000000000000000000000000000000000001",
    );

    let err = preflight(&registry, id, StagingMode::All).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::Unknown);
    assert_eq!(
        err.message,
        "A Git Command Failed Before Ship Finished — Refresh Preflight To See What Landed, Then Ship Again."
    );
    assert!(err.output.is_some(), "git's text is the output");
}

/// After a push the upstream's ahead/behind comes from the same status
/// snapshot.
#[test]
fn test_preflight_reads_upstream_tracking_after_a_push() {
    let repo = TempRepo::new("preflight-upstream");
    repo.add_bare_origin();
    let worktree = repo.add_worktree("wt", "swarm/tracked-abcd1234");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &worktree, "swarm/tracked-abcd1234");
    write_file(&worktree, "a.txt", "a");
    git_in(&worktree, &["add", "a.txt"]);
    git_in(&worktree, &["commit", "-m", "a"]);
    push(&registry, &RepoLocks::new(), id, None).unwrap();
    write_file(&worktree, "b.txt", "b");
    git_in(&worktree, &["add", "b.txt"]);
    git_in(&worktree, &["commit", "-m", "b"]);

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(
        result.upstream.as_deref(),
        Some("origin/swarm/tracked-abcd1234")
    );
    assert_eq!((result.ahead, result.behind), (1, 0));
}

/// "staged" mode previews and commits the index alone: a further
/// unstaged edit, an untracked file and an untracked secret are neither
/// counted nor deny-reported, and only the staged version is committed.
#[test]
fn test_staged_mode_preflight_and_commit_cover_the_index_alone() {
    let (_repo, worktree, registry, id) =
        fixture("staged-index-only", "swarm/staged-index-abcd1234");
    write_file(&worktree, "a.txt", "one\n");
    git_in(&worktree, &["add", "a.txt"]);
    write_file(&worktree, "a.txt", "one\ntwo\nthree\n");
    write_file(&worktree, "b.txt", "untracked\n");
    write_file(&worktree, ".env", "API_KEY=leak");

    let preview = preflight(&registry, id, StagingMode::Staged).unwrap();
    assert!(preview.skipped.is_empty(), "{:?}", preview.skipped);
    assert_eq!(
        preview.diff_stat,
        DiffStat {
            files_changed: 1,
            insertions: 1,
            deletions: 0
        }
    );

    let outcome = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::Staged, "feat: index only"),
        |_| {},
    )
    .unwrap();
    assert!(outcome.skipped.is_empty(), "{:?}", outcome.skipped);
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["a.txt"]);
    assert_eq!(
        preview.diff_stat,
        DiffStat {
            files_changed: outcome.files_changed,
            insertions: outcome.insertions,
            deletions: outcome.deletions,
        }
    );
}

/// A file named `HEAD` at the worktree root must not turn the preview's
/// `git diff HEAD` into an ambiguous revision-or-path (exit 128), which
/// would zero the diff stat for a real change.
#[test]
fn test_preview_diff_stat_counts_changes_beside_a_file_named_head() {
    let (_repo, worktree, registry, id) = fixture("preview-head-file", "swarm/head-file-abcd1234");
    write_file(&worktree, "HEAD", "not a revision\n");
    write_file(&worktree, "README.md", "hello\nchanged\n");

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(
        result.diff_stat,
        DiffStat {
            files_changed: 2,
            insertions: 2,
            deletions: 0
        }
    );
}

/// A commit needs a branch to land on: on a detached `HEAD` it is
/// refused as `InvalidBranch` (as preflight blocks and push refuses),
/// and nothing is committed.
#[test]
fn test_commit_refuses_a_detached_head() {
    let (_repo, worktree, registry, id) = fixture("commit-detached", "swarm/c-detached-abcd1234");
    git_in(&worktree, &["checkout", "--detach"]);
    let head = repo::head_sha(&worktree).unwrap();
    write_file(&worktree, "a.txt", "a");

    let err = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: nowhere to land"),
        |_| {},
    )
    .unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::InvalidBranch);
    assert_eq!(err.message, DETACHED_HEAD);
    assert_eq!(err.output, None);
    assert_eq!(repo::head_sha(&worktree).unwrap(), head);
    assert!(
        status::StatusSnapshot::read(&worktree)
            .unwrap()
            .classify()
            .staged
            .is_empty(),
        "nothing may have been staged"
    );
}

/// A detached `HEAD` is a blocker, never an error; the preflight then
/// reports the branch recorded on the worker.
#[test]
fn test_preflight_blocks_a_detached_head_and_reports_the_recorded_branch() {
    let (_repo, worktree, registry, id) =
        fixture("preflight-detached", "swarm/pf-detached-abcd1234");
    git_in(&worktree, &["checkout", "--detach"]);

    let result = preflight(&registry, id, StagingMode::All).unwrap();
    assert!(!result.can_ship);
    assert!(
        result.blockers.iter().any(|b| b.contains("Detached HEAD")),
        "{:?}",
        result.blockers
    );
    assert_eq!(result.branch, "swarm/pf-detached-abcd1234");
}

// ── Push ─────────────────────────────────────────────────────────────

/// B2: a commit made earlier ("Commit Only") is pushed with no fresh
/// `stage_and_commit` call.
#[test]
fn test_push_resolves_and_pushes_existing_head_with_no_prior_stage_and_commit_call() {
    let repo = TempRepo::new("push-stranded");
    let bare = repo.add_bare_origin();
    let worktree = repo.add_worktree("wt", "swarm/stranded-abcd1234");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &worktree, "swarm/stranded-abcd1234");
    write_file(&worktree, "feature.txt", "already committed");
    git_in(&worktree, &["add", "feature.txt"]);
    git_in(&worktree, &["commit", "-m", "feat: prior commit-only"]);
    let expected = repo::head_sha(&worktree).unwrap();

    let outcome = push(&registry, &RepoLocks::new(), id, None).unwrap();
    assert_eq!(outcome.sha, expected);
    assert_eq!(outcome.pushed_ref, "origin/swarm/stranded-abcd1234");
    assert_eq!(
        repo::rev_parse(&bare, "swarm/stranded-abcd1234").unwrap(),
        expected
    );
}

/// A worker on `branch` with a bare `origin` and one commit of work,
/// not yet pushed.
fn push_fixture(
    tag: &str,
    branch: &str,
) -> (
    TempRepo,
    std::path::PathBuf,
    std::path::PathBuf,
    WorkerRegistry,
    WorkerId,
) {
    let repo = TempRepo::new(tag);
    let bare = repo.add_bare_origin();
    let worktree = repo.add_worktree("wt", branch);
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &worktree, branch);
    write_file(&worktree, "feature.txt", "work");
    git_in(&worktree, &["add", "feature.txt"]);
    git_in(&worktree, &["commit", "-m", "feat: work"]);
    (repo, worktree, bare, registry, id)
}

/// B2: the push carries the sha that was read. A commit that lands on
/// the branch between the sha read and the push (the agent keeps
/// committing) must not ride along, and the outcome must report what was
/// pushed.
#[test]
fn test_push_commit_pushes_the_read_sha_when_a_racing_commit_lands_first() {
    let (_repo, worktree, bare, registry, id) = push_fixture("b2-race", "swarm/race-abcd1234");
    let info = worktree_info_for_worker(&registry, id).unwrap();
    let read_sha = repo::head_sha(&worktree).unwrap();

    // The race: another commit lands on the branch after the sha read.
    git_in(
        &worktree,
        &["commit", "--allow-empty", "-m", "racing commit"],
    );
    let racing_sha = repo::head_sha(&worktree).unwrap();
    assert_ne!(racing_sha, read_sha);

    let outcome = push::push_commit(
        &registry,
        id,
        &RepoLocks::new(),
        &info,
        "swarm/race-abcd1234",
        &read_sha,
        None,
    )
    .unwrap();

    let remote_tip = repo::rev_parse(&bare, "swarm/race-abcd1234").unwrap();
    assert_eq!(remote_tip, read_sha, "the remote must hold the read sha");
    assert_ne!(remote_tip, racing_sha);
    assert_eq!(outcome.sha, remote_tip);
}

/// B2: a remote that moved on is a non-fast-forward rejection, never a
/// forced overwrite.
#[test]
fn test_push_rejects_a_non_fast_forward_and_leaves_the_remote_unchanged() {
    let (repo, worktree, bare, registry, id) = push_fixture("b2-nff", "swarm/nff-abcd1234");
    let repo_locks = RepoLocks::new();
    push(&registry, &repo_locks, id, None).unwrap();

    // Someone else advances the remote branch.
    let other = repo.base().join("other");
    let bare_arg = bare.display().to_string();
    let other_arg = other.display().to_string();
    git_in(repo.base(), &["clone", &bare_arg, &other_arg]);
    for (key, value) in [("user.email", "o@example.com"), ("user.name", "Other")] {
        git_in(&other, &["config", key, value]);
    }
    git_in(&other, &["checkout", "swarm/nff-abcd1234"]);
    git_in(&other, &["commit", "--allow-empty", "-m", "someone else"]);
    git_in(&other, &["push", "origin", "swarm/nff-abcd1234"]);
    let remote_before = repo::rev_parse(&bare, "swarm/nff-abcd1234").unwrap();

    git_in(&worktree, &["commit", "--allow-empty", "-m", "local work"]);
    let err = push(&registry, &repo_locks, id, None).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PushRejected);
    assert_eq!(err.message, "`origin` Has Commits This Branch Doesn't.");
    let output = err.output.expect("git's rejection is the output");
    assert!(output.contains("[rejected]"), "{output}");
    assert_eq!(
        repo::rev_parse(&bare, "swarm/nff-abcd1234").unwrap(),
        remote_before
    );
}

/// Any other push refusal end to end, and the redaction proof for a push: a `pre-push`
/// hook that prints a credentialed URL and a token fails the push, and
/// its text reaches `output` redacted while the lead quotes none of it.
#[test]
fn test_push_refused_by_a_hook_outputs_its_text_redacted() {
    let (repo, _worktree, bare, registry, id) =
        push_fixture("push-leaky-hook", "swarm/leak-abcd1234");
    install_hook(&repo, "pre-push", LEAKY_HOOK);

    let err = push(&registry, &RepoLocks::new(), id, None).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::Unknown);
    assert_eq!(
        err.message,
        "Git Refused The Push — Fix What It Reports Below, Then Ship Again."
    );
    assert_redacted_hook_output(&err);
    assert!(repo::rev_parse(&bare, "swarm/leak-abcd1234").is_err());
}

/// A rejected commit end to end, and the redaction proof for a commit: a
/// `pre-commit` hook's text reaches `output` redacted.
#[test]
fn test_commit_rejected_by_a_hook_outputs_its_text_redacted() {
    let (repo, worktree, registry, id) = fixture("commit-leaky-hook", "swarm/leak-abcd1234");
    install_hook(&repo, "pre-commit", LEAKY_HOOK);
    write_file(&worktree, "a.txt", "a");

    let err = stage_and_commit(
        &registry,
        &RepoLocks::new(),
        id,
        &request(StagingMode::All, "feat: blocked"),
        |_| {},
    )
    .unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::HookFailed);
    assert_eq!(
        err.message,
        "Git Rejected The Commit — Fix What It Reports Below, Then Ship Again."
    );
    assert_redacted_hook_output(&err);
}

/// B2, the happy path: the outcome's sha is the remote tip and the local
/// `HEAD`, and the branch tracks `origin/<branch>` afterwards (a push of
/// a sha does not record an upstream by itself).
#[test]
fn test_push_outcome_sha_is_the_remote_tip_and_records_the_upstream() {
    let (_repo, worktree, bare, registry, id) = push_fixture("b2-happy", "swarm/happy-abcd1234");

    let outcome = push(&registry, &RepoLocks::new(), id, None).unwrap();

    let head = repo::head_sha(&worktree).unwrap();
    assert_eq!(outcome.sha, head);
    assert_eq!(
        repo::rev_parse(&bare, "swarm/happy-abcd1234").unwrap(),
        head
    );
    assert_eq!(outcome.pushed_ref, "origin/swarm/happy-abcd1234");
    assert_eq!(outcome.remote, "origin");
    assert_eq!(outcome.remote_ref, "refs/heads/swarm/happy-abcd1234");
    let upstream = git_in(
        &worktree,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ],
    );
    assert_eq!(upstream.stdout_trimmed(), "origin/swarm/happy-abcd1234");
}

/// The receipt is the push record, written by the push itself — no
/// `set_last_shipped` (so no event-log seq) is needed, and a branch
/// rename afterwards changes nothing.
#[test]
fn test_push_records_the_receipt_and_a_rename_does_not_change_it() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("b2-recorded", "swarm/rec-abcd1234");
    assert_eq!(recorded_push(&registry, id), None);

    let outcome = push(&registry, &RepoLocks::new(), id, None).unwrap();
    assert_eq!(registry.get_worker(&id).unwrap().last_shipped_seq, None);
    git_in(&worktree, &["branch", "-m", "swarm/rec-renamed"]);

    assert_eq!(
        recorded_push(&registry, id),
        Some(PushRecord {
            sha: outcome.sha,
            remote: "origin".to_owned(),
            remote_ref: "refs/heads/swarm/rec-abcd1234".to_owned(),
            pushed_ref: "origin/swarm/rec-abcd1234".to_owned(),
        })
    );
}

/// With a push record the compare page targets the pushed branch,
/// even after a rename; without one it falls back to the live branch.
#[test]
fn test_compare_url_uses_the_recorded_branch_after_a_rename() {
    let (repo, worktree, _bare, registry, id) = push_fixture("b2-compare", "swarm/cmp-abcd1234");
    push(&registry, &RepoLocks::new(), id, None).unwrap();
    repo.git(&[
        "remote",
        "set-url",
        "origin",
        "git@github.com:example/repo.git",
    ]);
    git_in(&worktree, &["branch", "-m", "swarm/cmp-renamed"]);

    let url = compare_url(&registry, id, "t", "b").unwrap();
    assert!(
        url.starts_with("https://github.com/example/repo/compare/main...swarm/cmp-abcd1234?"),
        "{url}"
    );
}

/// The record that built the compare URL comes back with it: the pushed
/// branch after a rename, `None` before any push (live branch).
#[test]
fn test_compare_url_with_record_returns_the_record_that_built_the_url() {
    let (repo, worktree, bare, registry, id) = push_fixture("b2-cmp-rec", "swarm/cr-abcd1234");
    repo.git(&[
        "remote",
        "set-url",
        "origin",
        "git@github.com:example/repo.git",
    ]);
    let (url, record) = compare_url_with_record(&registry, id, "t", "b").unwrap();
    assert!(url.contains("main...swarm/cr-abcd1234?"), "{url}");
    assert_eq!(record, None);

    repo.git(&["remote", "set-url", "origin", &bare.display().to_string()]);
    let outcome = push(&registry, &RepoLocks::new(), id, None).unwrap();
    repo.git(&[
        "remote",
        "set-url",
        "origin",
        "git@github.com:example/repo.git",
    ]);
    git_in(&worktree, &["branch", "-m", "swarm/cr-renamed"]);
    let (url, record) = compare_url_with_record(&registry, id, "t", "b").unwrap();
    let record = record.expect("a push is on record");
    assert_eq!(record.sha, outcome.sha);
    assert!(
        url.contains(&format!(
            "main...{}?",
            record.remote_ref.trim_prefix("refs/heads/")
        )),
        "{url}"
    );
}

/// S1: the pushed commit is the tip of the branch being pushed, not
/// whatever `HEAD` is by then (an agent may switch branches between the
/// branch read and the sha read).
#[test]
fn test_resolve_push_sha_is_the_branch_tip_not_head() {
    let (_repo, worktree, _bare, _registry, _id) = push_fixture("s1-tip", "swarm/tip-abcd1234");
    let tip = repo::head_sha(&worktree).unwrap();
    git_in(&worktree, &["switch", "-c", "swarm/elsewhere"]);
    git_in(&worktree, &["commit", "--allow-empty", "-m", "elsewhere"]);
    assert_ne!(repo::head_sha(&worktree).unwrap(), tip);

    assert_eq!(
        push::resolve_push_sha(&worktree, "swarm/tip-abcd1234").unwrap(),
        tip
    );
}

/// F8: push uses the branch checked out now, never the stale stored one.
#[test]
fn test_push_uses_live_branch_not_stale_stored_handle_branch() {
    let repo = TempRepo::new("push-live-branch");
    let bare = repo.add_bare_origin();
    let worktree = repo.add_worktree("wt", "swarm/original-abcd1234");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &worktree, "swarm/original-abcd1234");
    git_in(&worktree, &["branch", "-m", "swarm/renamed-abcd1234"]);
    write_file(&worktree, "feature.txt", "work");
    git_in(&worktree, &["add", "feature.txt"]);
    git_in(&worktree, &["commit", "-m", "feat: work"]);

    let outcome = push(&registry, &RepoLocks::new(), id, None).unwrap();
    assert_eq!(outcome.pushed_ref, "origin/swarm/renamed-abcd1234");
    assert!(repo::rev_parse(&bare, "swarm/renamed-abcd1234").is_ok());
    assert!(repo::rev_parse(&bare, "swarm/original-abcd1234").is_err());
}

/// The lead for a detached `HEAD`, at commit and push time.
const DETACHED_HEAD: &str = "The Worktree Has A Detached HEAD, So A Commit Would Land On No Branch — Check Out A Branch, Then Refresh Preflight.";

#[test]
fn test_push_hard_fails_on_detached_head() {
    let (_repo, worktree, registry, id) = fixture("push-detached", "swarm/detached-abcd1234");
    git_in(&worktree, &["checkout", "--detach"]);

    let err = push(&registry, &RepoLocks::new(), id, None).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::InvalidBranch);
    assert_eq!(err.message, DETACHED_HEAD);
    assert_eq!(err.output, None);
}

#[test]
fn test_push_refuses_protected_branch() {
    let repo = TempRepo::new("push-protected");
    let bare = repo.add_bare_origin();
    let wt = repo.add_worktree("wt", "swarm/prot-abcd1234");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &wt, "swarm/prot-abcd1234");
    git_in(&wt, &["switch", "-c", "release/x"]);
    let err = push(&registry, &RepoLocks::new(), id, None).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::InvalidBranch);
    assert_eq!(
        err.message,
        "Branch `release/x` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight."
    );
    assert_eq!(err.output, None);
    assert!(repo::rev_parse(&bare, "release/x").is_err());
}

#[test]
fn test_push_refuses_the_base_branch() {
    let repo = TempRepo::new("push-base");
    let bare = repo.add_bare_origin();
    repo.git(&["push", "origin", "main:trunk"]);
    repo.git(&["remote", "set-head", "origin", "trunk"]);
    let before = repo::rev_parse(&bare, "trunk").unwrap();
    let wt = repo.add_worktree("wt", "swarm/base-abcd1234");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &wt, "swarm/base-abcd1234");
    git_in(&wt, &["switch", "-c", "trunk"]);
    write_file(&wt, "x.txt", "x");
    git_in(&wt, &["add", "x.txt"]);
    git_in(&wt, &["commit", "-m", "feat: x"]);

    let err = push(&registry, &RepoLocks::new(), id, None).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::InvalidBranch);
    assert_eq!(
        err.message,
        "Branch `trunk` Is The Base Branch, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight."
    );
    assert_eq!(err.output, None);
    assert_eq!(repo::rev_parse(&bare, "trunk").unwrap(), before);
}

/// A branch named `+main` is a literal ref, not a forced push to `main`.
#[test]
fn test_push_of_a_force_marker_branch_never_overwrites_origin_main() {
    let repo = TempRepo::new("push-plus");
    let bare = repo.add_bare_origin();
    repo.git(&["push", "origin", "main"]);
    let original = repo::rev_parse(&bare, "main").unwrap();
    repo.git(&["commit", "--amend", "--allow-empty", "-m", "rewritten"]);
    let wt = repo.add_worktree("wt", "swarm/plus-abcd1234");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &wt, "swarm/plus-abcd1234");
    git_in(&wt, &["switch", "-c", "+main", "main"]);

    let outcome = push(&registry, &RepoLocks::new(), id, None).unwrap();
    assert_eq!(outcome.pushed_ref, "origin/+main");
    assert_eq!(repo::rev_parse(&bare, "main").unwrap(), original);
}

#[test]
fn test_push_without_origin_is_no_remote() {
    let (_repo, _worktree, registry, id) = fixture("push-no-remote", "swarm/no-remote-abcd1234");
    let err = push(&registry, &RepoLocks::new(), id, None).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::NoRemote);
    assert_eq!(err.message, NO_ORIGIN);
    assert_eq!(err.output, None);
}

/// The lead for a repository without `origin`, at push and compare time.
const NO_ORIGIN: &str =
    "The Repository Has No `origin` Remote To Push To — Add One, Then Refresh Preflight.";

/// A sha that is not an object id is refused before any git runs.
#[test]
fn test_push_commit_refuses_a_sha_that_is_not_an_object_id() {
    let (_repo, _worktree, registry, id) = fixture("push-not-an-id", "swarm/not-id-abcd1234");
    let info = worktree_info_for_worker(&registry, id).unwrap();
    let err = push::push_commit(
        &registry,
        id,
        &RepoLocks::new(),
        &info,
        "swarm/not-id-abcd1234",
        "HEAD",
        None,
    )
    .unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::Unknown);
    assert_eq!(
        err.message,
        "The Branch Resolved To `HEAD`, Which Is Not A Commit ID, So Nothing Was Pushed — Refresh Preflight."
    );
    assert_eq!(err.output, None);
}

/// The push is bound to the remote the preview showed. An `origin`
/// re-pointed between the preview and the push is refused before
/// anything is sent, as `pushRejected`, and neither remote receives the
/// branch.
#[test]
fn test_push_refuses_an_origin_changed_since_the_preview() {
    let branch = "swarm/moved-origin-abcd1234";
    let (repo, _worktree, bare, registry, id) = push_fixture("push-moved-origin", branch);
    let previewed = preflight(&registry, id, StagingMode::All)
        .unwrap()
        .remote
        .expect("the preview shows origin");

    let elsewhere = repo.base().join("elsewhere.git");
    std::fs::create_dir_all(&elsewhere).unwrap();
    git_in(&elsewhere, &["init", "--bare", "-b", "main"]);
    repo.git(&[
        "remote",
        "set-url",
        "origin",
        &elsewhere.display().to_string(),
    ]);

    let err = push(&registry, &RepoLocks::new(), id, Some(&previewed)).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PushRejected);
    assert_eq!(
        err.message,
        "The `origin` Push URL Changed After The Preview, So Nothing Was Pushed — Refresh Preflight To Review The New Destination."
    );
    assert_eq!((err.remedy, err.output), (None, None));
    for remote in [&bare, &elsewhere] {
        assert!(
            repo::rev_parse(remote, &format!("refs/heads/{branch}")).is_err(),
            "{} received the branch",
            remote.display()
        );
    }
    assert_eq!(recorded_push(&registry, id), None);
}

/// The reverse state: with the remote the preview showed, the push goes
/// through; a push URL changed since then (`remote.origin.pushurl`, where
/// `git push` actually sends) is refused like a changed `url`.
#[test]
fn test_push_with_the_previewed_remote_pushes_and_a_new_pushurl_is_refused() {
    let branch = "swarm/bound-origin-abcd1234";
    let (repo, worktree, bare, registry, id) = push_fixture("push-bound-origin", branch);
    let repo_locks = RepoLocks::new();
    let previewed = preflight(&registry, id, StagingMode::All)
        .unwrap()
        .remote
        .expect("the preview shows origin");

    let outcome = push(&registry, &repo_locks, id, Some(&previewed)).unwrap();
    assert_eq!(
        repo::rev_parse(&bare, &format!("refs/heads/{branch}")).unwrap(),
        outcome.sha
    );

    let elsewhere = repo.base().join("pushurl.git");
    std::fs::create_dir_all(&elsewhere).unwrap();
    git_in(&elsewhere, &["init", "--bare", "-b", "main"]);
    repo.git(&[
        "remote",
        "set-url",
        "--push",
        "origin",
        &elsewhere.display().to_string(),
    ]);
    git_in(&worktree, &["commit", "--allow-empty", "-m", "more work"]);
    let err = push(&registry, &repo_locks, id, Some(&previewed)).unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::PushRejected);
    assert!(repo::rev_parse(&elsewhere, &format!("refs/heads/{branch}")).is_err());
}

// ── Compare URL ──────────────────────────────────────────────────────

#[test]
fn test_compare_url_targets_the_live_branch_against_the_base() {
    let (repo, worktree, registry, id) = fixture("compare-url", "swarm/compare-abcd1234");
    repo.git(&["remote", "add", "origin", "git@github.com:example/repo.git"]);
    git_in(&worktree, &["branch", "-m", "swarm/compare-renamed"]);

    let url = compare_url(&registry, id, "Fix Thing", "Body.").unwrap();
    assert!(
        url.starts_with(
            "https://github.com/example/repo/compare/main...swarm/compare-renamed?quick_pull=1"
        ),
        "{url}"
    );
}

#[test]
fn test_compare_url_refuses_a_non_github_host() {
    let (repo, _worktree, registry, id) = fixture("compare-gitlab", "swarm/gitlab-abcd1234");
    repo.git(&[
        "remote",
        "add",
        "origin",
        "https://gitlab.com/example/repo.git",
    ]);

    let err = compare_url(&registry, id, "t", "b").unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::NonGitHubHost);
    assert_eq!(
        err.message,
        "`gitlab.com` Is Not A GitHub Host, So No Compare Link Was Built. The Push Is Unaffected — Open The Compare Page On `gitlab.com`."
    );
    assert_eq!(err.output, None);
}

#[test]
fn test_compare_url_refuses_an_unreadable_origin_url() {
    let (repo, _worktree, registry, id) = fixture("compare-unreadable", "swarm/unread-abcd1234");
    repo.git(&["remote", "add", "origin", "file:///srv/repo.git"]);

    let err = compare_url(&registry, id, "t", "b").unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::NonGitHubHost);
    assert_eq!(
        err.message,
        "The `origin` URL Could Not Be Read As A Host And Repository, So No Compare Link Was Built. The Push Is Unaffected — Open The Compare Page On Your Git Host."
    );
    assert_eq!(err.output, None);
}

#[test]
fn test_compare_url_without_origin_is_no_remote() {
    let (_repo, _worktree, registry, id) = fixture("compare-no-origin", "swarm/no-origin-abcd1234");

    let err = compare_url(&registry, id, "t", "b").unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::NoRemote);
    assert_eq!(err.message, NO_ORIGIN);
    assert_eq!(err.output, None);
}

/// At compare time several push URLs stay `nonGitHubHost` (no one host
/// to link to), with the lead a push refusal shows.
#[test]
fn test_compare_url_with_more_than_one_push_url_is_non_github_host() {
    let (repo, _worktree, registry, id) = fixture("compare-two-urls", "swarm/two-abcd1234");
    two_push_urls(&repo);

    let err = compare_url(&registry, id, "t", "b").unwrap_err();
    assert_eq!(err.kind, ShipErrorKind::NonGitHubHost);
    assert_eq!(err.message, TWO_PUSH_URLS);
    assert_eq!(err.output, None);
}
