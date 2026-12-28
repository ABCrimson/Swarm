//! Tests for the ship chain: its guards and branch resolution, and,
//! against disposable real repositories ([`TempRepo`]) with a worker on
//! a linked worktree, the whole chain, asserting on what actually landed
//! in git.

use std::path::Path;

use uuid::Uuid;

use super::*;
use crate::git::test_support::{
    TempRepo, arm, git_in, install_hook, lead_astray, link_dir, write_file,
};
use crate::worker::handle::{WorkerHandle, WorkerState};
use crate::worker::registry::PushRecord;

/// Registers a worker whose worktree is `worktree`, forked from
/// `repo`'s current `HEAD`.
fn register(registry: &WorkerRegistry, repo: &TempRepo, worktree: &Path, branch: &str) -> WorkerId {
    let base_commit = repo::head_sha(repo.root()).unwrap();
    register_at(registry, repo.root(), worktree, branch, &base_commit)
}

/// [`register`] with an explicit recorded base commit.
fn register_at(
    registry: &WorkerRegistry,
    repo_root: &Path,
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
        repo_root: Some(repo_root.display().to_string()),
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
        expected_seal: None,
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

    let err = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err();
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

    let pushed = push(&registry, &repo_locks, id, Expected::default()).unwrap();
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

    let err = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err();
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

/// A staged 6 MB file with a non-UTF-8 name never reaches a commit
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
            expected_seal: None,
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
/// retries it once, and a lock that is gone by then is survived.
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

    // Released as soon as the first try has failed: the retry succeeds.
    let release = format!(
        "alias.try=!git add a.txt || {{ rm '{}'; exit 1; }}",
        index_lock.display()
    );
    let output = mutate(
        &RepoLocks::new(),
        repo.root(),
        &args_in(&worktree, &["-c", &release, "try"]),
        None,
        cli::MUTATE_TIMEOUT,
    )
    .unwrap();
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
        repo.root(),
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
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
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

    let outcome = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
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
        Expected::default(),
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
    push(&registry, &repo_locks, id, Expected::default()).unwrap();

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
    let err = push(&registry, &repo_locks, id, Expected::default()).unwrap_err();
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

    let err = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err();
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

    let outcome = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();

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

    let outcome = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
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
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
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
    let outcome = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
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

/// The pushed commit is the tip of the branch being pushed, not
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

    let outcome = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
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

    let err = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err();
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
    let err = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err();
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

    let err = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err();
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

    let outcome = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    assert_eq!(outcome.pushed_ref, "origin/+main");
    assert_eq!(repo::rev_parse(&bare, "main").unwrap(), original);
}

#[test]
fn test_push_without_origin_is_no_remote() {
    let (_repo, _worktree, registry, id) = fixture("push-no-remote", "swarm/no-remote-abcd1234");
    let err = push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err();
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
        Expected::default(),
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

    let err = push(
        &registry,
        &RepoLocks::new(),
        id,
        Expected {
            remote: Some(&previewed),
            ..Expected::default()
        },
    )
    .unwrap_err();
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

    let outcome = push(
        &registry,
        &repo_locks,
        id,
        Expected {
            remote: Some(&previewed),
            ..Expected::default()
        },
    )
    .unwrap();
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
    let err = push(
        &registry,
        &repo_locks,
        id,
        Expected {
            remote: Some(&previewed),
            ..Expected::default()
        },
    )
    .unwrap_err();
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

// ── The seal: nothing is sent that was not shown ─────────────────────

/// What a page holds: the preflight, and a request bound to it.
fn sealed(
    registry: &WorkerRegistry,
    id: WorkerId,
    mode: StagingMode,
) -> (ShipPreflight, CommitRequest) {
    let shown = preflight(registry, id, mode).unwrap();
    let request = CommitRequest {
        expected_seal: Some(shown.seal.clone()),
        ..request(mode, "feat: as shown")
    };
    (shown, request)
}

fn commit(
    registry: &WorkerRegistry,
    id: WorkerId,
    request: &CommitRequest,
) -> Result<CommitOutcome, ShipError> {
    stage_and_commit(registry, &RepoLocks::new(), id, request, |_| {})
}

#[test]
fn test_a_sealed_commit_holds_exactly_what_was_shown() {
    let (_repo, worktree, registry, id) = fixture("seal-same", "swarm/seal-same");
    write_file(&worktree, "README.md", "changed\n");
    write_file(&worktree, "new.txt", "new\n");
    let (shown, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(
        shown.head_sha.as_deref(),
        Some(repo::head_sha(&worktree).unwrap().as_str())
    );
    assert_eq!(
        preflight(&registry, id, StagingMode::All).unwrap().seal,
        shown.seal,
        "nothing changed, so the seal stands"
    );

    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    assert_eq!(
        committed_paths(&worktree, &outcome.sha),
        ["README.md", "new.txt"]
    );
}

/// Every way a worktree can differ from the one that was read.
#[test]
fn test_a_sealed_commit_refuses_what_changed_after_the_preview() {
    type Change = fn(&Path);
    let changes: [(&str, Change); 8] = [
        ("content", |wt| write_file(wt, "README.md", "other\n")),
        ("one more file", |wt| write_file(wt, "more.txt", "x\n")),
        ("a file gone", |wt| {
            std::fs::remove_file(wt.join("new.txt")).unwrap()
        }),
        ("content of the same length, staged", |wt| {
            write_file(wt, "new.txt", "NEW\n");
            git_in(wt, &["add", "new.txt"]);
        }),
        ("a commit of the agent's own", |wt| {
            git_in(wt, &["commit", "-qam", "by the agent"]);
        }),
        // The same commit under another name: it would land where nobody looked.
        ("another branch", |wt| {
            git_in(wt, &["checkout", "-qb", "swarm/elsewhere"]);
        }),
        // The deny list keeps the file out and lets its removal through.
        ("a denied file taken out of the index", |wt| {
            git_in(wt, &["rm", "-q", "--cached", ".env"]);
        }),
        ("a file renamed into a denied name", |wt| {
            git_in(wt, &["mv", "config.txt", "secret.txt"]);
        }),
    ];
    for (index, (name, change)) in changes.into_iter().enumerate() {
        let branch = format!("swarm/seal-changed-{index}");
        let (_repo, worktree, registry, id) = fixture(&format!("seal-{index}"), &branch);
        write_file(&worktree, ".env", "A=1\n");
        write_file(&worktree, "config.txt", "port=1\n");
        git_in(&worktree, &["add", "-f", ".env", "config.txt"]);
        git_in(&worktree, &["commit", "-qm", "tracked"]);
        write_file(&worktree, "README.md", "changed\n");
        write_file(&worktree, "new.txt", "new\n");
        let (_, request) = sealed(&registry, id, StagingMode::All);
        change(&worktree);
        let head = repo::head_sha(&worktree).unwrap();

        let refused = commit(&registry, id, &request).unwrap_err();
        assert_eq!(refused.kind, ShipErrorKind::Changed, "{name}");
        assert_eq!(
            repo::head_sha(&worktree).unwrap(),
            head,
            "{name}: nothing was committed"
        );
    }
}

/// A denied file is not what would be sent, so the agent may go on writing it.
#[test]
fn test_a_seal_does_not_cover_what_is_left_out() {
    let (_repo, worktree, registry, id) = fixture("seal-denied", "swarm/seal-denied");
    write_file(&worktree, "README.md", "changed\n");
    write_file(&worktree, ".env", "A=1\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    write_file(&worktree, ".env", "A=2\n");
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(true)
    );
}

/// A removal that is staged is committed, whatever the deny list says of the
/// name, so the preflight names it.
#[test]
fn test_a_removal_of_a_denied_file_is_shown_and_committed() {
    let (_repo, worktree, registry, id) = fixture("seal-gone", "swarm/seal-gone");
    write_file(&worktree, ".env", "A=1\n");
    write_file(&worktree, "config.txt", "port=1\n");
    git_in(&worktree, &["add", "-f", ".env", "config.txt"]);
    git_in(&worktree, &["commit", "-qm", "tracked"]);
    git_in(&worktree, &["rm", "-q", "--cached", ".env"]);
    git_in(&worktree, &["mv", "config.txt", "secret.txt"]);

    let (shown, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(shown.gone, [".env", "config.txt"]);
    assert_eq!(skipped_paths(&shown.skipped), [".env", "secret.txt"]);
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    assert_eq!(
        committed_paths(&worktree, &outcome.sha),
        [".env", "config.txt"]
    );
}

/// A repository inside the worktree that is tracked as a commit.
fn with_submodule(worktree: &Path) -> std::path::PathBuf {
    let source = TempRepo::new("seal-lib");
    let from = source.root().display().to_string();
    git_in(worktree, &["clone", "-q", &from, "lib"]);
    git_in(worktree, &["add", "lib"]);
    git_in(worktree, &["commit", "-qm", "lib"]);
    worktree.join("lib")
}

fn commit_in_submodule(lib: &Path) {
    let who = [
        "-c",
        "user.name=A",
        "-c",
        "user.email=a@example.com",
        "-c",
        "commit.gpgsign=false",
    ];
    git_in(
        lib,
        &[
            &who[..],
            &["commit", "-q", "--allow-empty", "-m", "more"][..],
        ]
        .concat(),
    );
}

#[test]
fn test_a_seal_covers_the_commit_of_a_submodule() {
    let (_repo, worktree, registry, id) = fixture("seal-sub", "swarm/seal-sub");
    let lib = with_submodule(&worktree);
    commit_in_submodule(&lib);
    let (_, request) = sealed(&registry, id, StagingMode::All);
    commit_in_submodule(&lib);
    assert_eq!(
        commit(&registry, id, &request).unwrap_err().kind,
        ShipErrorKind::Changed
    );

    // What is not committed inside it stays there, and `git status` goes on
    // naming the submodule after `git add`.
    write_file(&lib, "README.md", "not committed\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(true)
    );
}

/// Staged mode commits the index, and the page shows the files on disk: both
/// have to stand. What is not staged may change.
#[test]
fn test_a_staged_seal_covers_the_index_and_the_disk() {
    let (_repo, worktree, registry, id) = fixture("seal-staged", "swarm/seal-staged");
    write_file(&worktree, "README.md", "staged\n");
    write_file(&worktree, ".env", "A=1\n");
    git_in(&worktree, &["add", "-f", "README.md", ".env"]);
    let (_, request) = sealed(&registry, id, StagingMode::Staged);
    write_file(&worktree, ".env", "A=2\n");
    write_file(&worktree, "loose.txt", "loose\n");
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(true)
    );

    write_file(&worktree, "README.md", "again\n");
    git_in(&worktree, &["add", "README.md"]);
    let (_, request) = sealed(&registry, id, StagingMode::Staged);
    write_file(&worktree, "README.md", "swapped\n");
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed, "only on disk");
    let (_, request) = sealed(&registry, id, StagingMode::Staged);
    git_in(&worktree, &["add", "README.md"]);
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed, "only in the index");
}

#[test]
fn test_a_seal_of_one_mode_is_none_of_the_other() {
    let (_repo, worktree, registry, id) = fixture("seal-mode", "swarm/seal-mode");
    write_file(&worktree, "README.md", "staged\n");
    git_in(&worktree, &["add", "README.md"]);
    let (_, request) = sealed(&registry, id, StagingMode::Staged);
    let other = CommitRequest {
        mode: StagingMode::All,
        ..request
    };
    assert_eq!(
        commit(&registry, id, &other).unwrap_err().kind,
        ShipErrorKind::Changed
    );
}

/// A hook that formats what it commits: the commit stands, and says that it
/// is not what was shown.
#[test]
fn test_a_hook_that_changes_the_commit_is_told() {
    let (repo, worktree, registry, id) = fixture("seal-hook", "swarm/seal-hook");
    install_hook(
        &repo,
        "pre-commit",
        "#!/bin/sh\necho formatted >> README.md\ngit add README.md\n",
    );
    write_file(&worktree, "README.md", "changed\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(false)
    );

    // The commit is made on the branch that was shown, and that is left since.
    install_hook(
        &repo,
        "pre-commit",
        "#!/bin/sh\ngit symbolic-ref HEAD refs/heads/swarm/elsewhere\ngit update-ref refs/heads/swarm/elsewhere \"$(git rev-parse refs/heads/swarm/seal-hook)\"\n",
    );
    write_file(&worktree, "README.md", "changed again\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(false),
        "on another branch"
    );

    install_hook(&repo, "pre-commit", "#!/bin/sh\n");
    write_file(&worktree, "README.md", "changed for the third time\n");
    let unsealed = self::request(StagingMode::All, "feat: old caller");
    assert_eq!(commit(&registry, id, &unsealed).unwrap().as_shown, None);
}

#[test]
fn test_a_hook_that_changes_the_message_is_told() {
    let (repo, worktree, registry, id) = fixture("seal-word", "swarm/seal-word");
    write_file(&worktree, "README.md", "changed\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    // A heading, a divider and a co-author: git's own cleaning is not a change.
    let request = CommitRequest {
        message: "feat: as shown  \n\n\n# Why\n---\nBecause\n\n".to_owned(),
        co_authored_by: Some("A <a@example.com>".to_owned()),
        ..request
    };
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(true)
    );

    // Git puts the trailers before the last lines when these begin with a `#`.
    write_file(&worktree, "README.md", "changed twice\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let request = CommitRequest {
        message: "feat: as shown\n\n# Why\n".to_owned(),
        ..request
    };
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(true)
    );

    // What a hook adds after it is shown on the receipt, and holds nothing up.
    let hooks = [
        ("echo 'Ticket: 1' >> \"$1\"", true),
        (
            "{ head -n 1 \"$1\"; echo 'Ticket: 1'; tail -n +2 \"$1\"; } > \"$1.new\"",
            true,
        ),
        ("sed '1s/$/ [T-1]/' \"$1\" > \"$1.new\"", false),
        ("sed '1s/^/T-1 /' \"$1\" > \"$1.new\"", false),
        ("sed '/^Swarm-/d' \"$1\" > \"$1.new\"", false),
        ("echo 'gone' > \"$1\"", false),
    ];
    for (nth, (hook, as_shown)) in hooks.into_iter().enumerate() {
        // `sed -i` takes other arguments on macOS.
        let script = format!(
            "#!/bin/sh\nset -e\n{hook}\nif [ -f \"$1.new\" ]; then mv \"$1.new\" \"$1\"; fi\n"
        );
        install_hook(&repo, "commit-msg", &script);
        write_file(&worktree, "README.md", &format!("changed again {nth}\n"));
        let (_, request) = sealed(&registry, id, StagingMode::All);
        let outcome = commit(&registry, id, &request).unwrap();
        assert_eq!(outcome.as_shown, Some(as_shown), "{hook}");
        let kept = outcome.message.unwrap();
        assert_eq!(
            kept,
            commit_message(&worktree, &outcome.sha).trim_end(),
            "{hook}"
        );
        if as_shown {
            assert!(
                kept.starts_with("feat: as shown\n") && kept.contains("\nTicket: 1"),
                "{kept}"
            );
        }
    }
}

/// `ENV~1` is a file of the repository, and Windows' name for the ignored `.env`.
#[cfg(windows)]
#[test]
fn test_a_short_name_does_not_commit_the_file_that_has_it() {
    for (nth, fscache) in ["true", "false"].into_iter().enumerate() {
        for mode in [StagingMode::All, StagingMode::Staged] {
            let branch = format!("swarm/short-{nth}");
            let (repo, worktree, registry, id) = fixture("ship-short", &branch);
            write_file(&worktree, ".gitignore", ".env\n");
            write_file(&worktree, "ENV~1", "old\n");
            git_in(&worktree, &["add", ".gitignore", "ENV~1"]);
            git_in(&worktree, &["commit", "-qm", "tilde"]);
            std::fs::remove_file(worktree.join("ENV~1")).unwrap();
            write_file(&worktree, ".env", "KEY=hunter2\n");
            if !worktree.join("ENV~1").exists() {
                println!("skipped: .env has no short name ENV~1 on this volume");
                return;
            }
            repo.git(&["config", "core.fscache", fscache]);
            write_file(&worktree, "README.md", "changed\n");
            git_in(&worktree, &["add", "README.md"]);

            let (shown, request) = sealed(&registry, id, mode);
            if mode == StagingMode::All {
                assert_eq!(skipped_paths(&shown.skipped), ["ENV~1"], "{fscache}");
                assert_eq!(
                    shown.skipped[0].reason,
                    "Skipped — Another File's Short Name"
                );
            }
            let outcome = commit(&registry, id, &request).unwrap();
            assert_eq!(outcome.as_shown, Some(true), "{fscache} {mode:?}");
            let patch = git_in(&worktree, &["show", "--format=", &outcome.sha]);
            let patch = String::from_utf8_lossy_owned(patch.stdout);
            assert!(!patch.contains("hunter2"), "{fscache} {mode:?}: {patch}");

            // A removal that is staged reads no file, and is shown.
            git_in(&worktree, &["rm", "-q", "--cached", "ENV~1"]);
            let (shown, request) = sealed(&registry, id, mode);
            assert!(
                shown.gone == ["ENV~1"] || shown.staged == ["ENV~1"],
                "{shown:?}"
            );
            let outcome = commit(&registry, id, &request).unwrap();
            assert_eq!(outcome.as_shown, Some(true), "{fscache} {mode:?}");
            assert_eq!(committed_paths(&worktree, &outcome.sha), ["ENV~1"]);
        }
    }
}

/// A `.git` that names a share. This machine is the one it names, so that a check
/// which fails to stop git makes no contact with another one either.
#[cfg(windows)]
const AWAY: &str = "//localhost/swarm-no-such-share/x";

/// Names of the device that opens shares. None of them goes to another machine
/// here: `localhost` is asked, if anybody is.
#[test]
#[cfg(windows)]
fn test_a_repository_behind_the_name_of_a_device_stops_the_ship() {
    let (_repo, worktree, registry, id) = fixture("ship-device", "swarm/device");
    std::fs::remove_dir_all(with_submodule(&worktree)).unwrap();
    for to in [
        "//./globalroot/device/mup/localhost/none",
        "//./global/unc/localhost/none",
        "//./c:/../unc/localhost/none",
    ] {
        write_file(&worktree, "lib/.git", &format!("gitdir: {to}\n"));
        let error = preflight(&registry, id, StagingMode::All).unwrap_err();
        let named = to.replace('/', r"\");
        assert_eq!(
            error.message,
            format!(
                "The Repository In `lib` Leads Git To Another Machine, `{named}` — Move Its `.git` Out Of The Worktree, Then Refresh."
            )
        );
    }
}

#[cfg(windows)]
#[test]
fn test_a_repository_that_leads_to_another_machine_stops_the_ship() {
    type Put = fn(&Path);
    let ways: [(&str, Put); 5] = [
        ("lib", |wt| {
            std::fs::remove_dir_all(with_submodule(wt)).unwrap();
            write_file(wt, "lib/.git", &format!("gitdir: {AWAY}\n"));
        }),
        ("lib", |wt| {
            write_file(&with_submodule(wt), ".git/commondir", AWAY)
        }),
        ("new", |wt| {
            write_file(wt, "new/.git", &format!("gitdir: {AWAY}\n"))
        }),
        ("a/new", |wt| {
            write_file(wt, "a/new/.git/HEAD", "ref: refs/heads/main\n");
            write_file(wt, "a/new/.git/commondir", AWAY);
        }),
        // Git goes through a junction as through a directory.
        ("j", |wt| {
            let out = wt.parent().unwrap().join("out");
            write_file(&out, ".git", &format!("gitdir: {AWAY}\n"));
            link_dir(&out, &wt.join("j"));
        }),
    ];
    for (nth, (folder, put)) in ways.into_iter().enumerate() {
        let (_repo, worktree, registry, id) = fixture("ship-away", &format!("swarm/away-{nth}"));
        put(&worktree);
        write_file(&worktree, "README.md", "changed\n");
        let head = repo::head_sha(&worktree).unwrap();
        let refused = [
            preflight(&registry, id, StagingMode::All).unwrap_err(),
            commit(&registry, id, &request(StagingMode::All, "feat: x")).unwrap_err(),
        ];
        for error in refused {
            assert_eq!(
                error.message,
                format!(
                    "The Repository In `{folder}` Leads Git To Another Machine, `localhost` — Move Its `.git` Out Of The Worktree, Then Refresh."
                ),
                "{nth}"
            );
        }
        assert_eq!(repo::head_sha(&worktree).unwrap(), head);
    }
}

/// Git obeys the repository that `.git` names, and an agent can write that file.
#[test]
fn test_a_worktree_that_leads_to_another_repository_is_not_shipped() {
    let (repo, worktree, registry, id) = fixture("ship-astray", "swarm/astray");
    write_file(&worktree, "README.md", "changed\n");
    let (other, marker) = lead_astray(&worktree);
    let refs = |repo: &TempRepo| repo.git(&["for-each-ref"]).stdout;
    let before = [refs(&repo), refs(&other)];
    let refused = [
        preflight(&registry, id, StagingMode::All).unwrap_err(),
        commit(&registry, id, &request(StagingMode::All, "feat: x")).unwrap_err(),
        push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err(),
        compare_url(&registry, id, "x", "").unwrap_err(),
    ];
    for error in refused {
        let told = (error.kind, error.message.as_str(), error.output);
        let astray = crate::git::belongs::Astray::GitFile.to_string();
        assert_eq!(told, (ShipErrorKind::Unknown, astray.as_str(), None));
    }
    assert!(!marker.exists(), "a program of the other repository ran");
    assert_eq!([refs(&repo), refs(&other)], before);

    // Moved out and repaired, as the refusal says, it ships again.
    std::fs::rename(worktree.join(".git"), repo.base().join("moved-out")).unwrap();
    repo.git(&["worktree", "repair"]);
    preflight(&registry, id, StagingMode::All).unwrap();
}

/// The worktree is whole there and git works in it. The person is told what is wrong
/// and not what git says of a folder that is gone.
#[test]
fn test_a_repository_that_was_moved_away_is_named_by_the_refusal() {
    let (repo, worktree, registry, id) = fixture("ship-moved", "swarm/moved");
    write_file(&worktree, "README.md", "changed\n");
    let new = repo.base().join("renamed");
    std::fs::rename(repo.root(), &new).unwrap();
    let path = worktree.display().to_string();
    git_in(&new, &["worktree", "repair", &path]);
    git_in(&worktree, &["status"]);
    let refused = [
        preflight(&registry, id, StagingMode::All).unwrap_err(),
        commit(&registry, id, &request(StagingMode::All, "feat: x")).unwrap_err(),
        push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap_err(),
        compare_url(&registry, id, "x", "").unwrap_err(),
    ];
    for error in refused {
        assert_eq!((error.kind, error.output), (ShipErrorKind::Unknown, None));
        assert_eq!(
            error.message,
            "No Repository Is At The Path That This Worktree Was Made From, So Swarm Runs No Git In The Worktree — Move The Repository Back, Or Put A Link To It There, Then Refresh."
        );
    }
    link_dir(&new, repo.root());
    commit(&registry, id, &request(StagingMode::All, "feat: x")).unwrap();
}

/// An agent can put a repository of its own into the folder of a submodule, whose
/// configuration names programs, and write into `.gitmodules` that git is to look.
#[test]
fn test_no_program_of_a_repository_in_a_submodules_folder_runs() {
    let (_repo, worktree, registry, id) = fixture("ship-sub-evil", "swarm/sub-evil");
    let lib = with_submodule(&worktree);
    let modules = "[submodule \"lib\"]\n\tpath = lib\n\turl = ./lib\n\tignore = none\n";
    write_file(&worktree, ".gitmodules", modules);
    git_in(&worktree, &["add", ".gitmodules"]);
    git_in(&worktree, &["commit", "-qm", "modules"]);
    let same_size = std::fs::read_to_string(lib.join("README.md")).unwrap();
    let same_size = same_size.to_uppercase();
    let theirs = TempRepo::new("ship-sub-theirs");
    let marker = arm(&theirs, &lib);
    write_file(&lib, ".gitattributes", "* filter=evil\n");
    let config = theirs.root().join(".git/config");
    std::fs::copy(config, lib.join(".git/config")).unwrap();
    write_file(&lib, "README.md", "HELLO\n");
    let ran = || std::fs::remove_file(&marker).is_ok();
    git_in(&worktree, &["status"]);
    assert!(ran(), "what is to be avoided");

    // Of a file with the size that it had, only the filter can say whether it changed.
    write_file(&lib, "README.md", &same_size);
    write_file(&worktree, "README.md", "changed\n");
    git_in(&worktree, &["diff", "HEAD", "--numstat"]);
    assert!(ran(), "what is to be avoided");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    assert!(!ran(), "preflight");
    let outcome = commit(&registry, id, &request).unwrap();
    assert!(!ran(), "commit");
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["README.md"]);

    // What is not committed in there is no change of this worktree.
    let nothing = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!((nothing.unstaged.len(), nothing.can_ship), (0, false));
    commit_in_submodule(&lib);
    let _ = std::fs::remove_file(&marker);
    for (mode, change) in [(StagingMode::All, "a.txt"), (StagingMode::Staged, "b.txt")] {
        write_file(&worktree, change, "x\n");
        git_in(&worktree, &["add", change]);
        write_file(&lib, "README.md", &format!("{change}\n"));
        let (shown, request) = sealed(&registry, id, mode);
        assert_eq!(shown.staged, [change]);
        let outcome = commit(&registry, id, &request).unwrap();
        assert_eq!(outcome.as_shown, Some(true));
        let committed = committed_paths(&worktree, &outcome.sha);
        assert_eq!(
            committed.contains(&"lib".to_owned()),
            mode == StagingMode::All
        );
        let _ = push(&registry, &RepoLocks::new(), id, Expected::default());
        assert!(!ran(), "{mode:?}");
    }
}

/// A person can tell git to leave a submodule out of what is changed, in the
/// configuration also against `.gitmodules`. A commit leaves it out as well.
#[test]
fn test_a_submodule_that_git_is_told_to_ignore_is_not_shipped() {
    let (_repo, worktree, registry, id) = fixture("ship-sub-ignore", "swarm/sub-ignore");
    let lib = with_submodule(&worktree);
    let modules =
        |ignore: &str| format!("[submodule \"a.lib\"]\n\tpath = lib\n\turl = ./lib\n{ignore}");
    write_file(&worktree, ".gitmodules", &modules("\tignore = all\n"));
    git_in(&worktree, &["add", ".gitmodules"]);
    git_in(&worktree, &["commit", "-qm", "modules"]);
    commit_in_submodule(&lib);
    let unstaged = || preflight(&registry, id, StagingMode::All).unwrap().unstaged;
    assert_eq!(unstaged().len(), 0);
    git_in(&worktree, &["config", "submodule.a.lib.ignore", "none"]);
    assert_eq!(unstaged(), ["lib"]);
    git_in(&worktree, &["config", "submodule.a.lib.ignore", "all"]);
    write_file(&worktree, ".gitmodules", &modules(""));
    assert_eq!(unstaged(), [".gitmodules"]);
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    assert_eq!(committed_paths(&worktree, &outcome.sha), [".gitmodules"]);

    // The word for all submodules holds where none is said for the one.
    git_in(&worktree, &["config", "--unset", "submodule.a.lib.ignore"]);
    assert_eq!(unstaged(), ["lib"]);
    git_in(&worktree, &["config", "diff.ignoreSubmodules", "all"]);
    assert_eq!(unstaged().len(), 0);
    git_in(&worktree, &["config", "submodule.a.lib.ignore", "none"]);
    assert_eq!(unstaged(), ["lib"]);
}

/// A git that trusts every directory goes to the share, finds nobody, and says
/// nothing of the folder. The runners of GitHub are set up like that.
#[cfg(windows)]
#[test]
fn test_a_git_that_trusts_every_directory_still_names_the_folder_that_leads_away() {
    let (_repo, worktree, _registry, _id) = fixture("ship-trust", "swarm/trust");
    write_file(&worktree, "new/.git", &format!("gitdir: {AWAY}\n"));
    let listed =
        |ask: &[&str]| git_in(&worktree, &[&["-c", "safe.directory=*"], ask].concat()).stdout;
    let ask = super::status::ask_for_others(&worktree);
    let ask = ask.each_ref().map(String::as_str);
    let from = ask.iter().position(|&arg| arg == "ls-files").unwrap();
    assert_eq!(listed(&ask[from..]), b"", "what is to be avoided");
    assert_eq!(listed(&ask), b"new/\0");
}

#[test]
fn test_a_push_refuses_a_branch_that_moved_and_sends_nothing() {
    let (_repo, worktree, bare, registry, id) = push_fixture("seal-push", "swarm/seal-push");
    let shown = repo::head_sha(&worktree).unwrap();
    git_in(&worktree, &["commit", "-q", "--allow-empty", "-m", "later"]);
    let expected = |sha| Expected {
        branch: Some("swarm/seal-push"),
        sha: Some(sha),
        ..Expected::default()
    };

    let refused = push(&registry, &RepoLocks::new(), id, expected(&shown)).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);
    assert!(repo::rev_parse(&bare, "refs/heads/swarm/seal-push").is_err());

    let now = repo::head_sha(&worktree).unwrap();
    git_in(&worktree, &["checkout", "-qb", "swarm/elsewhere"]);
    let refused = push(&registry, &RepoLocks::new(), id, expected(&now)).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);
    git_in(&worktree, &["checkout", "-q", "swarm/seal-push"]);

    let sent = push(&registry, &RepoLocks::new(), id, expected(&now)).unwrap();
    assert_eq!(sent.sha, now);
}

/// Somebody's configuration must not send what no page has named.
#[test]
fn test_a_push_takes_no_tag_along() {
    let (_repo, worktree, bare, registry, id) = push_fixture("seal-tag", "swarm/seal-tag");
    git_in(&worktree, &["config", "push.followTags", "true"]);
    git_in(&worktree, &["tag", "-a", "v9", "-m", "unseen"]);
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    assert!(repo::rev_parse(&bare, "refs/heads/swarm/seal-tag").is_ok());
    assert!(repo::rev_parse(&bare, "refs/tags/v9").is_err());
}

/// The net difference hides a file that came and went; the push does not.
#[test]
fn test_preflight_names_every_commit_that_would_go_and_what_is_wrong_in_it() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-wait", "swarm/seal-wait");
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    write_file(&worktree, ".env", "KEY=1\n");
    git_in(&worktree, &["add", "-f", ".env"]);
    git_in(&worktree, &["commit", "-qm", "wip"]);
    git_in(&worktree, &["rm", "-q", ".env"]);
    git_in(
        &worktree,
        &["commit", "-qm", "clean up", "-m", "It held a key."],
    );

    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    let told: Vec<(&str, Option<u32>, Vec<&str>)> = shown
        .unpushed
        .iter()
        .map(|one| {
            (
                one.subject.as_str(),
                one.files,
                skipped_paths(&one.withheld),
            )
        })
        .collect();
    // `.env` is gone from the tree and from every diff against it.
    assert_eq!(
        told,
        [
            ("clean up", Some(1), vec![]),
            ("wip", Some(1), vec![".env"])
        ]
    );
    assert_eq!(shown.unpushed[0].message, "clean up\n\nIt held a key.");
    assert!(!shown.unpushed_more);
}

#[test]
fn test_preflight_counts_a_commit_that_is_older_than_the_thread() {
    let repo = TempRepo::new("seal-base");
    repo.add_bare_origin();
    git_in(
        repo.root(),
        &["push", "-q", "origin", "HEAD:refs/heads/main"],
    );
    git_in(repo.root(), &["fetch", "-q", "origin"]);
    git_in(
        repo.root(),
        &["commit", "-q", "--allow-empty", "-m", "never pushed"],
    );
    let worktree = repo.add_worktree("wt", "swarm/seal-base");
    let registry = WorkerRegistry::new();
    let id = register(&registry, &repo, &worktree, "swarm/seal-base");

    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(shown.ahead, 0);
    let subjects: Vec<&str> = shown
        .unpushed
        .iter()
        .map(|one| one.subject.as_str())
        .collect();
    assert_eq!(subjects, ["never pushed"]);
}

#[test]
fn test_preflight_shows_fifty_commits_and_says_that_there_are_more() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-many", "swarm/seal-many");
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    for n in 0..51 {
        git_in(
            &worktree,
            &["commit", "-q", "--allow-empty", "-m", &format!("c{n}")],
        );
    }
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!((shown.unpushed.len(), shown.unpushed_more), (50, true));
}

/// A junction to a repository of this machine is skipped as before.
#[cfg(windows)]
#[test]
fn test_a_junction_to_a_repository_here_does_not_stop_the_ship() {
    let (_repo, worktree, registry, id) = fixture("ship-junction", "swarm/junction");
    let other = TempRepo::new("ship-junction-other");
    link_dir(other.root(), &worktree.join("j"));
    write_file(&worktree, "README.md", "changed\n");
    let (shown, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(skipped_paths(&shown.skipped), ["j/"]);
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["README.md"]);
}

/// A reader that will not open a file must not call it unchanged.
#[test]
fn test_a_name_with_a_replacement_character_is_sealed_by_its_content() {
    let (_repo, worktree, registry, id) = fixture("seal-fffd", "swarm/seal-fffd");
    write_file(&worktree, "a\u{fffd}.txt", "shown\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    write_file(&worktree, "a\u{fffd}.txt", "other\n");
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);
    let (_, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(true)
    );
}

/// On Windows git goes through a junction, and would commit a file from outside
/// the worktree. Elsewhere the file is gone, and the link is committed as a link.
#[test]
fn test_a_file_behind_a_link_is_not_committed() {
    let (repo, worktree, registry, id) = fixture("seal-link", "swarm/seal-link");
    write_file(&worktree, "d/a.txt", "ours\n");
    git_in(&worktree, &["add", "d/a.txt"]);
    git_in(&worktree, &["commit", "-qm", "d"]);
    std::fs::remove_dir_all(worktree.join("d")).unwrap();
    let out = repo.base().join("out");
    write_file(&out, "a.txt", "from outside\n");
    link_dir(&out, &worktree.join("d"));
    let (_, request) = sealed(&registry, id, StagingMode::All);
    if cfg!(unix) {
        let outcome = commit(&registry, id, &request).unwrap();
        assert_eq!(outcome.as_shown, Some(true));
        let made = git_in(
            &worktree,
            &["ls-tree", "-r", "--format=%(objectmode) %(path)", "HEAD"],
        );
        assert_eq!(made.stdout_trimmed(), "100644 README.md\n120000 d");
        return;
    }
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Unknown);
    assert_eq!(
        refused.message,
        "`d/a.txt` Could Not Be Read As A File Of This Worktree, So Nothing Was Committed — Make It Readable Or Move It Out Of The Worktree, Then Read The Changes Again."
    );
    let staged = git_in(&worktree, &["diff", "--cached", "--name-only"]);
    assert!(staged.stdout.is_empty(), "nothing was staged");
}

/// Nothing that git can call a change is taken for one that came in between.
#[test]
fn test_every_kind_of_change_is_committed_as_shown() {
    type Change = fn(&Path);
    let (_repo, worktree, registry, id) = fixture("seal-kinds", "swarm/seal-kinds");
    let kinds: [(&str, Change); 13] = [
        ("renamed and written to", |wt| {
            git_in(wt, &["mv", "a b.txt", "\u{fc}.txt"]);
            write_file(wt, "\u{fc}.txt", "1\n2\n3\n4\n5\n6\n");
        }),
        ("renamed on disk, told with `add -N`", |wt| {
            std::fs::rename(wt.join("b.txt"), wt.join("c.txt")).unwrap();
            git_in(wt, &["add", "-N", "c.txt"]);
        }),
        ("staged, and written again", |wt| {
            write_file(wt, "b.txt", "staged\n");
            git_in(wt, &["add", "b.txt"]);
            write_file(wt, "b.txt", "and again\n");
        }),
        ("staged, and gone", |wt| {
            write_file(wt, "new.txt", "staged\n");
            git_in(wt, &["add", "new.txt"]);
            std::fs::remove_file(wt.join("new.txt")).unwrap();
            write_file(wt, "README.md", "beside it\n");
        }),
        ("out of the index, and on disk", |wt| {
            write_file(wt, "b.txt", "not yet\n");
            git_in(wt, &["rm", "-q", "--cached", "b.txt"]);
        }),
        ("a file that became a directory", |wt| {
            std::fs::remove_file(wt.join("b.txt")).unwrap();
            write_file(wt, "b.txt/inner.txt", "x\n");
        }),
        ("a directory that became a file", |wt| {
            std::fs::remove_dir_all(wt.join("dir")).unwrap();
            write_file(wt, "dir", "x\n");
        }),
        ("Windows line ends", |wt| {
            git_in(wt, &["config", "core.autocrlf", "true"]);
            write_file(wt, "b.txt", "one\r\ntwo\r\n");
        }),
        ("Windows line ends that git has too", |wt| {
            write_file(wt, "b.txt", "one\r\ntwo\r\n");
            git_in(wt, &["commit", "-qam", "line ends"]);
            git_in(wt, &["config", "core.autocrlf", "true"]);
            write_file(wt, "b.txt", "one\r\ntwo\r\nthree\r\n");
        }),
        ("an attribute that goes with its file", |wt| {
            write_file(wt, ".gitattributes", "b.txt filter=x eol=crlf\n");
            git_in(wt, &["add", ".gitattributes"]);
            git_in(wt, &["commit", "-qm", "attributes"]);
            git_in(wt, &["config", "filter.x.clean", "tr a-z A-Z"]);
            write_file(wt, "b.txt", "four\r\n");
            std::fs::remove_file(wt.join(".gitattributes")).unwrap();
        }),
        ("a filter that was there", |wt| {
            git_in(wt, &["config", "filter.y.clean", "tr a-z A-Z"]);
            write_file(wt, ".gitattributes", "b.txt filter=y\n");
            write_file(wt, "b.txt", "five\n");
        }),
        ("no text, and nothing at all", |wt| {
            std::fs::write(wt.join("b.txt"), [0, 159, 146, 150]).unwrap();
            write_file(wt, "empty.txt", "");
        }),
        ("a repository that is no submodule", |wt| {
            write_file(wt, "README.md", "beside that\n");
            std::fs::create_dir(wt.join("inner")).unwrap();
            git_in(&wt.join("inner"), &["init", "-q"]);
        }),
    ];
    for (name, change) in kinds {
        git_in(&worktree, &["config", "core.autocrlf", "false"]);
        for (path, text) in [
            ("a b.txt", "1\n2\n3\n4\n5\n"),
            ("b.txt", "one\ntwo\nthree\n"),
            ("dir/x.txt", "x\n"),
        ] {
            let dir = worktree.join(path.split('/').next().unwrap());
            if path != "a b.txt" && dir.is_dir() != path.contains('/') {
                let _ = std::fs::remove_dir_all(&dir);
                let _ = std::fs::remove_file(&dir);
            }
            write_file(&worktree, path, text);
        }
        git_in(&worktree, &["add", "-A"]);
        git_in(&worktree, &["commit", "-q", "--allow-empty", "-m", "start"]);
        change(&worktree);
        let (shown, request) = sealed(&registry, id, StagingMode::All);
        let outcome = commit(&registry, id, &request);
        let outcome = outcome.unwrap_or_else(|error| panic!("{name}: {error:?} {shown:?}"));
        assert_eq!(outcome.as_shown, Some(true), "{name}");
        let left = git_in(&worktree, &["status", "--porcelain"]).stdout_trimmed();
        assert!(left.is_empty() || left == "?? inner/", "{name}: {left}");
        assert_eq!(
            outcome.files_changed, shown.diff_stat.files_changed,
            "{name}"
        );
    }
}

/// What Windows has no word for: the bit that makes a file a program, and where
/// a link points.
#[cfg(unix)]
#[test]
fn test_a_seal_covers_the_mode_of_a_file_and_the_target_of_a_link() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let (_repo, worktree, registry, id) = fixture("seal-mode-bit", "swarm/seal-mode-bit");
    write_file(&worktree, "run.sh", "#!/bin/sh\n");
    symlink("README.md", worktree.join("link")).unwrap();
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let mode = std::fs::Permissions::from_mode(0o755);
    std::fs::set_permissions(worktree.join("run.sh"), mode).unwrap();
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);

    let (_, request) = sealed(&registry, id, StagingMode::All);
    std::fs::remove_file(worktree.join("link")).unwrap();
    symlink("run.sh", worktree.join("link")).unwrap();
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);
    let (_, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(
        commit(&registry, id, &request).unwrap().as_shown,
        Some(true)
    );
}

/// The files are compared once more when they are staged. A clean filter runs in
/// between, so it can stand for an agent that writes just then.
#[test]
fn test_a_file_written_while_the_others_are_staged_stops_the_commit() {
    let (_repo, worktree, registry, id) = fixture("seal-late", "swarm/seal-late");
    let late = "cat; echo late >> README.md";
    git_in(&worktree, &["config", "filter.late.clean", late]);
    write_file(&worktree, ".gitattributes", "*.late filter=late\n");
    git_in(&worktree, &["add", ".gitattributes"]);
    git_in(&worktree, &["commit", "-qm", "a filter"]);
    write_file(&worktree, "README.md", "changed\n");
    write_file(&worktree, "z.late", "new\n");
    let head = repo::head_sha(&worktree).unwrap();
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);
    assert_eq!(repo::head_sha(&worktree).unwrap(), head);
    let written = std::fs::read_to_string(worktree.join("README.md")).unwrap();
    // Git can run the filter more than once.
    assert!(written.starts_with("changed\nlate\n"), "{written}");
}

/// Two windows press the button for one reading: one commit.
#[test]
fn test_one_seal_is_good_for_one_commit() {
    let (_repo, worktree, registry, id) = fixture("seal-once", "swarm/seal-once");
    write_file(&worktree, "README.md", "changed\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    commit(&registry, id, &request).unwrap();
    let head = repo::head_sha(&worktree).unwrap();
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);
    assert_eq!(repo::head_sha(&worktree).unwrap(), head);
}

/// A merge that brings in a credential of its own, and one of the branch that it
/// merged: each is named with the commit that has it.
#[test]
fn test_preflight_looks_into_merges() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-merge", "swarm/seal-merge");
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    git_in(&worktree, &["checkout", "-qb", "side"]);
    write_file(&worktree, "side.pem", "x\n");
    git_in(&worktree, &["add", "side.pem"]);
    git_in(&worktree, &["commit", "-qm", "of the side"]);
    git_in(&worktree, &["checkout", "-q", "swarm/seal-merge"]);
    git_in(&worktree, &["commit", "-q", "--allow-empty", "-m", "ours"]);
    git_in(&worktree, &["merge", "-q", "--no-commit", "side"]);
    write_file(&worktree, "merge.pem", "x\n");
    git_in(&worktree, &["add", "merge.pem"]);
    git_in(&worktree, &["commit", "-qm", "the merge"]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    let mut told: Vec<(&str, Vec<&str>)> = shown
        .unpushed
        .iter()
        .map(|one| (one.subject.as_str(), skipped_paths(&one.withheld)))
        .collect();
    told.sort_unstable();
    assert_eq!(
        told,
        [
            ("of the side", vec!["side.pem"]),
            ("ours", vec![]),
            ("the merge", vec!["merge.pem"]),
        ]
    );
}

/// `git replace` shows one commit for another, and a push sends the real one.
#[test]
fn test_a_replaced_commit_hides_nothing() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-replace", "swarm/seal-replace");
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    let real = || repo::head_sha(&worktree).unwrap();
    let clean = real();
    write_file(&worktree, ".env", "KEY=1\n");
    git_in(&worktree, &["add", "-f", ".env"]);
    git_in(&worktree, &["commit", "-qm", "the real one"]);
    let bad = real();
    git_in(&worktree, &["replace", &bad, &clean]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(shown.unpushed[0].subject, "the real one");
    assert_eq!(skipped_paths(&shown.unpushed[0].withheld), [".env"]);
    git_in(&worktree, &["replace", "-d", &bad]);

    // What is staged and hidden by a tree that is not the one of the commit.
    write_file(&worktree, "evil.txt", "unseen\n");
    git_in(&worktree, &["add", "evil.txt"]);
    let tree = git_in(&worktree, &["write-tree"]).stdout_trimmed();
    let other = git_in(&worktree, &["commit-tree", &tree, "-p", &clean, "-m", "x"]);
    git_in(&worktree, &["replace", &bad, &other.stdout_trimmed()]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(shown.staged, ["evil.txt"]);
}

/// The page shows the files, and a commit takes the index. `git status` calls the
/// two the same for a file with a mark, or with the size and the time that the
/// index has for it, and is not believed.
#[test]
fn test_a_text_that_git_calls_unchanged_is_not_committed_unseen() {
    type Hide = fn(&Path);
    let ways: [(&str, Hide); 4] = [
        ("assume unchanged", |wt| {
            git_in(wt, &["update-index", "--assume-unchanged", "README.md"]);
        }),
        ("skip worktree", |wt| {
            git_in(wt, &["update-index", "--skip-worktree", "README.md"]);
        }),
        // With this setting `git add` itself leaves the first mark.
        ("core.ignoreStat", |wt| {
            git_in(wt, &["config", "core.ignoreStat", "true"]);
            write_file(wt, "README.md", "unseen!\n");
            git_in(wt, &["add", "README.md"]);
        }),
        // On Linux git also looks at the time of the last change of the inode, which
        // nobody can set, and sees the file when a second begins in between.
        ("the same size and time", |wt| {
            git_in(wt, &["config", "core.trustctime", "false"]);
        }),
    ];
    let hour_ago = std::time::SystemTime::now() - Duration::from_hours(1);
    let set_time = |wt: &Path| {
        let file = std::fs::File::options()
            .write(true)
            .open(wt.join("README.md"));
        file.unwrap().set_modified(hour_ago).unwrap();
    };
    for (nth, (name, hide)) in ways.into_iter().enumerate() {
        for mode in [StagingMode::All, StagingMode::Staged] {
            let branch = format!("swarm/seal-unseen-{nth}");
            let (_repo, worktree, registry, id) = fixture("seal-unseen", &branch);
            write_file(&worktree, "README.md", "unseen!\n");
            set_time(&worktree);
            git_in(&worktree, &["add", "README.md"]);
            hide(&worktree);
            write_file(&worktree, "README.md", "harmless");
            if nth == 3 {
                set_time(&worktree);
            }
            let (shown, request) = sealed(&registry, id, mode);
            assert_eq!(shown.staged, ["README.md"], "{name}");
            assert!(shown.unstaged.is_empty(), "{name}: git sees nothing");
            let head = repo::head_sha(&worktree).unwrap();

            let refused = commit(&registry, id, &request).unwrap_err();
            assert_eq!(refused.kind, ShipErrorKind::Unknown, "{name} {mode:?}");
            let mark = ["assume-unchanged", "skip-worktree", "assume-unchanged"].get(nth);
            let why = mark.map_or_else(
                || "`README.md` Is Another On Disk Than It Is Staged, And Git Does Not See It, So Nothing Was Committed — Save The File Once More, Then Read The Changes Again.".to_owned(),
                |mark| format!("Git Is Told Not To Look At `README.md`, Which Is Another On Disk Than It Is Staged, So Nothing Was Committed — Run `git update-index --no-{mark}` On It, Then Read The Changes Again."),
            );
            assert_eq!(refused.message, why);
            assert_eq!(repo::head_sha(&worktree).unwrap(), head, "{name}");

            // The way on that it names. Neither text is lost by it.
            match mark {
                Some(mark) => drop(git_in(
                    &worktree,
                    &["update-index", &format!("--no-{mark}"), "README.md"],
                )),
                None => write_file(&worktree, "README.md", "harmless"),
            }
            let staged = git_in(&worktree, &["show", ":README.md"]).stdout_trimmed();
            assert_eq!(staged, "unseen!", "{name}");
            let (shown, request) = sealed(&registry, id, mode);
            assert_eq!(shown.unstaged, ["README.md"], "{name}: git sees it");
            if mode == StagingMode::Staged {
                let refused = commit(&registry, id, &request).unwrap_err();
                assert_eq!(
                    refused.message,
                    "`README.md` Changed On Disk After It Was Staged, And The Page Shows It As It Is There, So Nothing Was Committed — Ship Everything, Or Commit What Is Staged By Hand With `git commit`."
                );
            }
            let (_, request) = sealed(&registry, id, StagingMode::All);
            let outcome = commit(&registry, id, &request).unwrap();
            assert_eq!(outcome.as_shown, Some(true), "{name}");
            let text = git_in(&worktree, &["show", "HEAD:README.md"]).stdout_trimmed();
            assert_eq!(text, "harmless", "{name}");
        }
    }
}

/// What the page shows of the files of a thread, by path: the lines of each patch.
fn shown_by_the_page(worktree: &Path, base: &str) -> Vec<(String, String)> {
    let shown = crate::git::changes::changes(worktree, base).unwrap();
    let files = shown.files.into_iter().map(|file| {
        let path = Path::new(&file.path);
        let lines = file.withheld.unwrap_or_else(|| {
            let patch = crate::git::changes::file_diff(worktree, base, path).unwrap();
            let body = patch
                .patch
                .lines()
                .skip_while(|line| !line.starts_with("@@"));
            body.skip(1).collect::<Vec<_>>().join("|")
        });
        (file.path, lines)
    });
    files.collect()
}

/// A thread in a sparse checkout of `in`, whose branch has a file, a credential and
/// a submodule outside of it, and `other`, a branch that changes all of them.
fn sparse_fixture(tag: &str) -> (TempRepo, std::path::PathBuf, WorkerRegistry, WorkerId) {
    let branch = format!("swarm/{tag}");
    let (repo, worktree, _, _) = fixture(tag, &branch);
    let link = |worktree: &Path, commit: &str| {
        let entry = format!("160000,{commit},out/lib");
        git_in(worktree, &["update-index", "--add", "--cacheinfo", &entry]);
    };
    let first = repo::head_sha(&worktree).unwrap();
    write_file(&worktree, "in/a.txt", "a\n");
    write_file(&worktree, "out/b.txt", "b\n");
    write_file(&worktree, "out/.env", "KEY=1\n");
    git_in(&worktree, &["add", "-f", "in", "out/b.txt", "out/.env"]);
    link(&worktree, &first);
    git_in(&worktree, &["commit", "-qm", "two"]);
    let second = repo::head_sha(&worktree).unwrap();
    git_in(&worktree, &["checkout", "-qb", "other"]);
    write_file(&worktree, "in/a.txt", "theirs\n");
    write_file(&worktree, "out/b.txt", "b of theirs\n");
    write_file(&worktree, "out/.env", "KEY=2\n");
    write_file(&worktree, "out/new.txt", "new\n");
    git_in(
        &worktree,
        &["add", "-f", "in", "out/b.txt", "out/.env", "out/new.txt"],
    );
    link(&worktree, &second);
    git_in(&worktree, &["commit", "-qm", "theirs"]);
    git_in(&worktree, &["checkout", "-q", &branch]);
    let registry = WorkerRegistry::new();
    let id = register_at(&registry, repo.root(), &worktree, &branch, &second);
    (repo, worktree, registry, id)
}

/// A sparse checkout leaves a file out of the worktree, and `cherry-pick -n`,
/// `revert -n` and a merge stage another text for it. The page shows that text, and
/// a commit has it, whether the entry has its mark or lost it.
#[test]
fn test_what_a_sparse_checkout_leaves_out_is_committed_as_the_index_has_it() {
    let cases = [
        ("--cone", true),
        ("--cone", false),
        ("--no-cone", true),
        ("--sparse-index", true),
    ];
    for (nth, (cone, is_marked)) in cases.into_iter().enumerate() {
        for mode in [StagingMode::All, StagingMode::Staged] {
            let name = format!("{cone} {is_marked} {mode:?}");
            let (_repo, worktree, registry, id) = sparse_fixture(&format!("sparse-{nth}"));
            git_in(&worktree, &["sparse-checkout", "set", cone, "in"]);
            git_in(&worktree, &["cherry-pick", "-n", "other"]);
            if !is_marked {
                let all = ["out/b.txt", "out/new.txt", "out/lib", "out/.env"];
                git_in(
                    &worktree,
                    &[&["update-index", "--no-skip-worktree"], &all[..]].concat(),
                );
                let said = git_in(&worktree, &["status", "--porcelain"]).stdout_trimmed();
                assert!(said.contains("MD out/b.txt"), "the control: {said}");
            }
            assert!(!worktree.join("out").exists(), "the control");

            let base = repo::head_sha(&worktree).unwrap();
            let page = shown_by_the_page(&worktree, &base);
            let page: Vec<_> = page
                .iter()
                .map(|(path, say)| (path.as_str(), say.as_str()))
                .collect();
            let credential = "Looks Like A Credential";
            let submodule = "A Submodule, With A History Of Its Own";
            assert_eq!(
                page,
                [
                    ("in/a.txt", "-a|+theirs"),
                    ("out/.env", credential),
                    ("out/b.txt", "-b|+b of theirs"),
                    ("out/lib", submodule),
                    ("out/new.txt", "+new"),
                ],
                "{name}"
            );
            let (shown, request) = sealed(&registry, id, mode);
            assert!(shown.unstaged.is_empty(), "{name}: {:?}", shown.unstaged);
            assert_eq!(skipped_paths(&shown.skipped), ["out/.env"], "{name}");
            let outcome = commit(&registry, id, &request);
            let outcome = outcome.unwrap_or_else(|error| panic!("{name}: {error:?}"));
            assert_eq!(outcome.as_shown, Some(true), "{name}");
            assert_eq!(
                committed_paths(&worktree, &outcome.sha),
                ["in/a.txt", "out/b.txt", "out/lib", "out/new.txt"],
                "{name}"
            );
            assert_eq!(
                outcome.files_changed, shown.diff_stat.files_changed,
                "{name}"
            );
            assert_eq!(outcome.insertions, shown.diff_stat.insertions, "{name}");
            for (path, text) in [
                ("out/b.txt", "b of theirs"),
                ("out/new.txt", "new"),
                ("out/.env", "KEY=1"),
            ] {
                let said = git_in(&worktree, &["show", &format!("HEAD:{path}")]);
                assert_eq!(said.stdout_trimmed(), text, "{name}");
            }

            // The credential was unstaged, which takes the mark away, and it is not
            // a deletion for that: neither for the page nor for the next commit.
            assert!(
                shown_by_the_page(&worktree, &outcome.sha).is_empty(),
                "{name}"
            );
            let (shown, _) = sealed(&registry, id, StagingMode::All);
            assert!(
                shown.unstaged.is_empty() && shown.staged.is_empty(),
                "{name}"
            );
        }
    }
}

/// A file that stands outside of a sparse checkout is on the disk, so that is what
/// counts. One whose patterns are gone again is a deletion.
#[test]
fn test_what_stands_outside_of_a_sparse_checkout_is_committed_from_the_disk() {
    let (_repo, worktree, registry, id) = sparse_fixture("sparse-disk");
    git_in(&worktree, &["sparse-checkout", "set", "in"]);
    write_file(&worktree, "out/b.txt", "on the disk\n");
    write_file(&worktree, "out/more.txt", "more\n");
    let (shown, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(shown.unstaged, ["out/b.txt"]);
    assert_eq!(shown.untracked, ["out/more.txt"]);
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    assert_eq!(
        committed_paths(&worktree, &outcome.sha),
        ["out/b.txt", "out/more.txt"]
    );

    git_in(
        &worktree,
        &["config", "--worktree", "core.sparseCheckout", "false"],
    );
    std::fs::remove_file(worktree.join("out/b.txt")).unwrap();
    git_in(
        &worktree,
        &["update-index", "--no-skip-worktree", "out/lib", "out/.env"],
    );
    let (shown, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(shown.unstaged, ["out/.env", "out/b.txt", "out/lib"]);
    let page = shown_by_the_page(&worktree, &outcome.sha);
    assert_eq!(page[1], ("out/b.txt".to_owned(), "-on the disk".to_owned()));
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    assert_eq!(
        committed_paths(&worktree, &outcome.sha),
        ["out/.env", "out/b.txt", "out/lib"]
    );
}

/// The entry of the index stands for a file that is not on the disk, so another
/// entry, or no mark any more, is something else than what was shown.
#[test]
fn test_a_seal_covers_what_the_index_alone_has() {
    type Change = fn(&Path);
    let changes: [(&str, Change); 4] = [
        ("another text", |wt| {
            git_in(
                wt,
                &[
                    "update-index",
                    "--cacheinfo",
                    &format!("100644,{},out/b.txt", entry(wt, "in/a.txt")),
                ],
            );
            git_in(wt, &["update-index", "--skip-worktree", "out/b.txt"]);
        }),
        ("another mode", |wt| {
            git_in(
                wt,
                &[
                    "update-index",
                    "--cacheinfo",
                    &format!("100755,{},out/b.txt", entry(wt, "out/b.txt")),
                ],
            );
            git_in(wt, &["update-index", "--skip-worktree", "out/b.txt"]);
        }),
        ("on the disk again", |wt| {
            write_file(wt, "out/b.txt", "b of theirs\n")
        }),
        ("no sparse checkout any more, and no mark", |wt| {
            git_in(
                wt,
                &["config", "--worktree", "core.sparseCheckout", "false"],
            );
            git_in(wt, &["update-index", "--no-skip-worktree", "out/b.txt"]);
        }),
    ];
    fn entry(worktree: &Path, path: &str) -> String {
        git_in(worktree, &["rev-parse", &format!(":{path}")]).stdout_trimmed()
    }
    for (nth, (name, change)) in changes.into_iter().enumerate() {
        for mode in [StagingMode::All, StagingMode::Staged] {
            let (_repo, worktree, registry, id) = sparse_fixture(&format!("sparse-seal-{nth}"));
            git_in(&worktree, &["sparse-checkout", "set", "in"]);
            git_in(&worktree, &["cherry-pick", "-n", "other"]);
            let (_, request) = sealed(&registry, id, mode);
            change(&worktree);
            let refused = commit(&registry, id, &request).unwrap_err();
            assert_eq!(refused.kind, ShipErrorKind::Changed, "{name} {mode:?}");
        }
    }
}

/// A sparse checkout that ends is no change of the index or of the disk, and it makes
/// a deletion of a file that has no mark.
#[test]
fn test_a_seal_covers_that_a_file_is_left_out() {
    for mode in [StagingMode::All, StagingMode::Staged] {
        let (_repo, worktree, registry, id) = sparse_fixture("sparse-ends");
        git_in(&worktree, &["sparse-checkout", "set", "in"]);
        git_in(&worktree, &["cherry-pick", "-n", "other"]);
        git_in(
            &worktree,
            &["update-index", "--no-skip-worktree", "out/b.txt"],
        );
        let (_, request) = sealed(&registry, id, mode);
        let end = ["config", "--worktree", "core.sparseCheckout", "false"];
        git_in(&worktree, &end);
        let refused = commit(&registry, id, &request).unwrap_err();
        assert_eq!(refused.kind, ShipErrorKind::Changed, "{mode:?}");
    }
}

/// A hook stands for an agent that stages something else for a file that only the
/// index has, after the last look at it. Neither the disk nor the seal says so.
#[test]
fn test_what_is_staged_meanwhile_for_a_file_that_is_left_out_stops_the_commit() {
    for change in [
        "--cacheinfo 100644,$(git rev-parse HEAD:in/a.txt),out/b.txt",
        "--cacheinfo 100755,$(git rev-parse :out/b.txt),out/b.txt",
        "--force-remove out/b.txt",
    ] {
        let (repo, worktree, registry, id) = sparse_fixture("sparse-meanwhile");
        git_in(&worktree, &["sparse-checkout", "set", "in"]);
        git_in(&worktree, &["cherry-pick", "-n", "other"]);
        write_file(&worktree, "in/a.txt", "of the agent\n");
        let (_, request) = sealed(&registry, id, StagingMode::All);
        install_hook(
            &repo,
            "post-index-change",
            &format!(
                "#!/bin/sh\n[ -e ../done ] && exit\n[ \"$(git show :in/a.txt)\" = 'of the agent' ] || exit\necho > ../done\ngit update-index {change}\n"
            ),
        );
        let refused = commit(&registry, id, &request).unwrap_err();
        assert!(repo.base().join("done").exists(), "the control: {change}");
        assert_eq!(refused.kind, ShipErrorKind::Changed, "{change}");
    }
}

/// Git takes a new file for the new name of one that is gone, also of one that is
/// only left out. That one is no deletion.
#[test]
fn test_a_new_file_is_not_the_new_name_of_one_that_is_left_out() {
    let (_repo, worktree, registry, id) = fixture("sparse-renamed", "swarm/sparse-renamed");
    let text = "a line of some length\n".repeat(9);
    write_file(&worktree, "in/a.txt", "a\n");
    write_file(&worktree, "out/x.txt", &text);
    git_in(&worktree, &["add", "-A"]);
    git_in(&worktree, &["commit", "-qm", "two"]);
    git_in(&worktree, &["sparse-checkout", "set", "in"]);
    git_in(
        &worktree,
        &["update-index", "--no-skip-worktree", "out/x.txt"],
    );
    write_file(&worktree, "in/y.txt", &text);
    git_in(&worktree, &["add", "-N", "in/y.txt"]);
    let said = git_in(&worktree, &["status", "--porcelain=v2"]).stdout_trimmed();
    assert!(said.contains("in/y.txt\tout/x.txt"), "the control: {said}");
    let head = repo::head_sha(&worktree).unwrap();
    let page = shown_by_the_page(&worktree, &head);
    let paths: Vec<&str> = page.iter().map(|(path, _)| path.as_str()).collect();
    assert_eq!(paths, ["in/y.txt"]);
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["in/y.txt"]);
}

/// `git add` of a file takes what is below its name out of the index. Of what the
/// page does not call deleted nothing is.
#[test]
fn test_a_file_in_the_place_of_a_folder_that_is_left_out_stops_the_commit() {
    for is_picked in [true, false] {
        let (_repo, worktree, registry, id) = sparse_fixture("sparse-place");
        git_in(&worktree, &["sparse-checkout", "set", "in"]);
        if is_picked {
            git_in(&worktree, &["cherry-pick", "-n", "other"]);
        }
        write_file(&worktree, "out", "a file\n");
        let (_, request) = sealed(&registry, id, StagingMode::All);
        let refused = commit(&registry, id, &request).unwrap_err();
        assert_eq!(refused.kind, ShipErrorKind::Unknown);
        assert_eq!(
            refused.message,
            "`out/.env` Is Left Out Of This Checkout, And A File Stands Where Its Folder Would Be, So Nothing Was Committed — Move That File To Another Name, Then Read The Changes Again."
        );
        std::fs::rename(worktree.join("out"), worktree.join("out.txt")).unwrap();
        let (_, request) = sealed(&registry, id, StagingMode::All);
        let outcome = commit(&registry, id, &request).unwrap();
        assert_eq!(outcome.as_shown, Some(true));
        assert!(committed_paths(&worktree, &outcome.sha).contains(&"out.txt".to_owned()));
    }
}

/// The size limit is for what is committed, which nobody can measure on the disk
/// here.
#[test]
fn test_a_large_file_that_is_left_out_is_skipped() {
    let (_repo, worktree, registry, id) = sparse_fixture("sparse-large");
    let large = "x\n".repeat(3 * 1024 * 1024);
    write_file(&worktree, "out/b.txt", &large);
    git_in(&worktree, &["add", "out/b.txt"]);
    std::fs::remove_file(worktree.join("out/b.txt")).unwrap();
    git_in(&worktree, &["update-index", "--skip-worktree", "out/b.txt"]);
    write_file(&worktree, "in/a.txt", "beside it\n");
    let (shown, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(skipped_paths(&shown.skipped), ["out/b.txt"]);
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    assert_eq!(committed_paths(&worktree, &outcome.sha), ["in/a.txt"]);
}

/// A file that is gone for another reason than these is a deletion, also when git
/// is told not to look at it, and what is staged for it is not committed unseen.
#[test]
fn test_a_file_that_is_gone_unseen_is_not_committed_as_it_is_staged() {
    for mode in [StagingMode::All, StagingMode::Staged] {
        let (_repo, worktree, registry, id) = fixture("seal-gone-unseen", "swarm/gone-unseen");
        write_file(&worktree, "README.md", "staged\n");
        git_in(&worktree, &["add", "README.md"]);
        git_in(
            &worktree,
            &["update-index", "--assume-unchanged", "README.md"],
        );
        std::fs::remove_file(worktree.join("README.md")).unwrap();
        let (_, request) = sealed(&registry, id, mode);
        let refused = commit(&registry, id, &request).unwrap_err();
        assert!(
            refused
                .message
                .contains("`git update-index --no-assume-unchanged`"),
            "{refused:?}"
        );
        git_in(
            &worktree,
            &["update-index", "--no-assume-unchanged", "README.md"],
        );
        let (shown, request) = sealed(&registry, id, StagingMode::All);
        assert_eq!(shown.unstaged, ["README.md"]);
        let outcome = commit(&registry, id, &request).unwrap();
        assert_eq!(outcome.as_shown, Some(true));
        assert_eq!(git_in(&worktree, &["ls-tree", "HEAD"]).stdout_trimmed(), "");
    }
}

/// The repository names a program that tells git which files changed. Nobody has
/// pressed a button yet, and it could say that none did.
#[test]
fn test_preflight_asks_no_file_system_monitor() {
    let (repo, worktree, registry, id) = fixture("seal-monitor", "swarm/seal-monitor");
    let mark = repo.base().join("asked");
    let says = format!("echo x >> '{}'; echo", mark.display());
    let says = says.replace('\\', "/");
    git_in(&worktree, &["config", "core.fsmonitor", &says]);
    write_file(&worktree, "README.md", "changed\n");
    let (shown, _) = sealed(&registry, id, StagingMode::All);
    assert_eq!(shown.unstaged, ["README.md"]);
    assert!(!mark.exists());
}

/// `git add` of a path takes all that is below it, so the removal of a file is
/// not told to it: a directory can stand there now.
#[test]
fn test_a_credential_in_the_place_of_a_file_is_not_staged() {
    let (_repo, worktree, registry, id) = fixture("seal-place", "swarm/seal-place");
    write_file(&worktree, "conf", "x\n");
    git_in(&worktree, &["add", "conf"]);
    git_in(&worktree, &["commit", "-qm", "conf"]);
    std::fs::remove_file(worktree.join("conf")).unwrap();
    write_file(&worktree, "conf/.env", "KEY=hunter2\n");
    write_file(&worktree, "conf/a.txt", "a\n");
    let (shown, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(skipped_paths(&shown.skipped), ["conf/.env"]);

    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    assert_eq!(
        committed_paths(&worktree, &outcome.sha),
        ["conf", "conf/a.txt"]
    );
    let left = git_in(&worktree, &["status", "--porcelain", "-uall"]).stdout_trimmed();
    assert_eq!(left, "?? conf/.env");
    let key = git_in(&worktree, &["hash-object", "conf/.env"]).stdout_trimmed();
    let kept = crate::git::cli::run(&args_in(&worktree, &["cat-file", "-e", &key]), READ_TIMEOUT);
    assert!(!kept.unwrap().success(), "git has no copy of it");
}

/// An attribute says what git makes of a file. One that comes between the look
/// and the button would commit another text than the one that was shown.
#[test]
fn test_a_seal_covers_what_git_makes_of_a_file() {
    for (nth, attribute) in ["filter=x", "working-tree-encoding=UTF-7"]
        .into_iter()
        .enumerate()
    {
        for mode in [StagingMode::All, StagingMode::Staged] {
            let branch = format!("swarm/seal-attribute-{nth}");
            let (repo, worktree, registry, id) = fixture("seal-attribute", &branch);
            write_file(&worktree, "README.md", "+ADw-harmless\n");
            git_in(&worktree, &["add", "README.md"]);
            git_in(&worktree, &["config", "filter.x.clean", "echo unseen"]);
            let (_, request) = sealed(&registry, id, mode);
            let attributes = format!("README.md {attribute}\n");
            write_file(repo.root(), ".git/info/attributes", &attributes);
            let refused = commit(&registry, id, &request).unwrap_err();
            assert_eq!(refused.kind, ShipErrorKind::Changed, "{attribute} {mode:?}");
        }
    }
}

/// Commits `.env` and takes it away again.
fn commit_a_key_and_clean_up(worktree: &Path) {
    write_file(worktree, ".env", "KEY=1\n");
    git_in(worktree, &["add", "-f", ".env"]);
    git_in(worktree, &["commit", "-qm", "holds a key"]);
    git_in(worktree, &["rm", "-q", ".env"]);
    git_in(worktree, &["commit", "-qm", "clean"]);
}

/// The subject of each commit that waits, and what is wrong in it.
fn waiting(shown: &ShipPreflight) -> Vec<(&str, Vec<&str>)> {
    shown
        .unpushed
        .iter()
        .map(|one| (one.subject.as_str(), skipped_paths(&one.withheld)))
        .collect()
}

/// The refs of `origin` tell what the place has that is fetched from. A push to
/// another one sends what that one lacks, and nobody here knows what it is.
#[test]
fn test_preflight_takes_no_word_of_origin_for_another_place() {
    let (repo, worktree, _bare, registry, id) = push_fixture("seal-fork", "swarm/seal-fork");
    commit_a_key_and_clean_up(&worktree);
    git_in(
        &worktree,
        &["push", "-q", "origin", "HEAD:refs/heads/internal"],
    );
    let fork = repo.base().join("public.git");
    git_in(repo.base(), &["init", "-q", "--bare", "public.git"]);
    let fork = fork.display().to_string();
    git_in(&worktree, &["config", "remote.origin.pushurl", &fork]);

    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(shown.remote, Some(fork));
    let all = [
        ("clean", vec![]),
        ("holds a key", vec![".env"]),
        ("feat: work", vec![]),
        ("initial", vec![]),
    ];
    assert_eq!(waiting(&shown), all, "all that a push can send");
    assert!(!shown.unpushed_more);
}

/// Two ways to write the address of one repository are one place.
#[test]
fn test_preflight_knows_one_place_by_two_addresses() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-ssh", "swarm/seal-ssh");
    let url = "https://github.com/example/tides";
    git_in(&worktree, &["remote", "set-url", "origin", url]);
    let ssh = "git@GitHub.com:example/tides.git";
    git_in(&worktree, &["config", "remote.origin.pushurl", ssh]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(waiting(&shown), [("feat: work", vec![])]);
    let fork = "git@github.com:somebody/tides.git";
    git_in(&worktree, &["config", "remote.origin.pushurl", fork]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(
        shown.unpushed.len(),
        2,
        "also the one that `origin/main` has"
    );
    // With two addresses nothing is pushed, so there is no other place.
    let add = ["config", "--add", "remote.origin.pushurl", ssh];
    git_in(&worktree, &add);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(waiting(&shown), [("feat: work", vec![])]);
}

/// The refs of `origin` tell of the place that is fetched from. When that is
/// another one than the push goes to, or nobody can say so, they hide nothing.
#[test]
fn test_a_fetch_from_another_place_hides_no_commit() {
    for (fetch, push_to, is_one) in [
        (
            "https://git.corp:8443/o/r.git",
            "https://git.corp:9443/o/r.git",
            false,
        ),
        (
            "http://localhost:3000/o/r",
            "http://localhost:4000/o/r",
            false,
        ),
        ("alice@server:git/app", "bob@server:git/app", false),
        ("server:git/app", "ssh://server/git/app", false),
        ("", "https://example.com/o/public", false),
        (
            "https://git.corp/o/r.git",
            "https://git.corp:443/o/r.git",
            true,
        ),
    ] {
        let (_repo, worktree, _bare, registry, id) = push_fixture("seal-urls", "swarm/seal-urls");
        commit_a_key_and_clean_up(&worktree);
        git_in(&worktree, &["push", "-q", "origin", "HEAD"]);
        if fetch.is_empty() {
            git_in(&worktree, &["config", "--unset", "remote.origin.url"]);
        } else {
            git_in(&worktree, &["config", "remote.origin.url", fetch]);
        }
        git_in(&worktree, &["config", "remote.origin.pushurl", push_to]);
        let shown = preflight(&registry, id, StagingMode::All).unwrap();
        let has_key = |(_, withheld): &(&str, Vec<&str>)| withheld == &[".env"];
        assert_eq!(
            waiting(&shown).iter().any(has_key),
            !is_one,
            "{fetch} {push_to}"
        );
        assert_eq!(waiting(&shown).is_empty(), is_one, "{fetch} {push_to}");
    }
}

/// Each branch that has commits of the push, as a page tells it.
fn told(shown: &ShipPreflight) -> Vec<(&str, u32)> {
    let branches = shown.unpushed_elsewhere.branches.iter();
    branches
        .map(|one| (one.branch.as_str(), one.commits))
        .collect()
}

/// A ref of `origin` for another branch can be out of date, and anybody can write
/// one. So it takes a commit of the thread off the list of names, but it is told
/// whose word that is, and what the commit holds is looked through all the same.
#[test]
fn test_a_ref_of_another_branch_hides_no_commit_of_the_thread() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-ref", "swarm/seal-ref");
    git_in(&worktree, &["update-ref", "refs/remotes/origin/x", "HEAD"]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(waiting(&shown), [], "before a push");
    assert_eq!(told(&shown), [("origin/x", 1)]);
    assert_eq!(shown.unpushed_elsewhere.waiting, 1);
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    commit_a_key_and_clean_up(&worktree);
    let key = git_in(&worktree, &["rev-parse", "HEAD^"]).stdout_trimmed();

    // Also as the name that stands for another ref.
    for (name, args) in [
        ("origin/x", ["update-ref", "refs/remotes/origin/x", "HEAD"]),
        (
            "origin/HEAD",
            [
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/heads/swarm/seal-ref",
            ],
        ),
    ] {
        git_in(&worktree, &args);
        let shown = preflight(&registry, id, StagingMode::All).unwrap();
        assert_eq!(waiting(&shown), []);
        assert_eq!(told(&shown), [(name, 2)]);
        let there = &shown.unpushed_elsewhere;
        assert!(there.all_read && there.waiting == 2);
        let [bad] = &there.withheld[..] else {
            panic!("{there:?}")
        };
        assert_eq!((&bad.sha, bad.subject.as_str()), (&key, "holds a key"));
        assert_eq!(bad.branch.as_deref(), Some(name));
        assert_eq!(skipped_paths(&bad.files), [".env"]);
        git_in(&worktree, &["update-ref", "-d", "refs/remotes/origin/x"]);
    }
}

/// Nobody reads by name what a merge of another branch took over, however much it
/// is. It is told by branch and number, and holds nothing.
#[test]
fn test_a_merge_of_another_branch_is_told_by_its_number() {
    let (repo, worktree, _bare, registry, id) = push_fixture("seal-taken", "swarm/seal-taken");
    repo.git(&["checkout", "-q", "-b", "develop"]);
    for n in 0..60 {
        repo.git(&["commit", "-q", "--allow-empty", "-m", &format!("d{n}")]);
    }
    repo.git(&["push", "-q", "origin", "develop"]);
    repo.git(&["checkout", "-q", "-b", "of-it"]);
    repo.git(&["commit", "-q", "--allow-empty", "-m", "beside it"]);
    repo.git(&["push", "-q", "origin", "of-it"]);
    let from = |branch: &str| git_in(&worktree, &["merge", "-q", "-m", branch, branch]);
    from("origin/develop");
    for is_pushed in [false, true] {
        let shown = preflight(&registry, id, StagingMode::All).unwrap();
        let mut own = waiting(&shown);
        if !is_pushed {
            assert_eq!(own.pop(), Some(("feat: work", vec![])));
        }
        assert_eq!(own, [("origin/develop", vec![])]);
        assert!(!shown.unpushed_more);
        // Of two with as many the one that has nothing else comes first.
        assert_eq!(told(&shown), [("origin/develop", 60), ("origin/of-it", 60)]);
        let there = &shown.unpushed_elsewhere;
        assert_eq!((there.waiting, there.more_branches), (60, 0));
        assert!(there.all_read && there.withheld.is_empty());
        if !is_pushed {
            let first = git_in(&worktree, &["rev-parse", "HEAD^1"]).stdout_trimmed();
            let target = "HEAD^1:refs/heads/swarm/seal-taken";
            git_in(&worktree, &["push", "-q", "origin", target]);
            assert_eq!(
                git_in(&worktree, &["rev-parse", "origin/swarm/seal-taken"]).stdout_trimmed(),
                first
            );
        }
    }

    // A credential in it holds the push, by its commit and its branch.
    repo.git(&["checkout", "-q", "develop"]);
    commit_a_key_and_clean_up(repo.root());
    repo.git(&["push", "-q", "origin", "develop"]);
    from("origin/develop");
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(told(&shown), [("origin/develop", 62), ("origin/of-it", 60)]);
    let [bad] = &shown.unpushed_elsewhere.withheld[..] else {
        panic!("{:?}", shown.unpushed_elsewhere)
    };
    assert_eq!(
        (bad.subject.as_str(), bad.branch.as_deref()),
        ("holds a key", Some("origin/develop"))
    );

    // A push sends all of them, and then none waits.
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(waiting(&shown), []);
    assert_eq!(told(&shown), []);
    assert_eq!(shown.unpushed_elsewhere.withheld, []);
}

/// Whoever works in the clone writes the name of a ref and the subject of a commit.
/// A ref can lead to a tag, and one that stands for another says nothing new.
#[test]
fn test_what_is_told_of_another_branch_holds_no_token_and_no_name_twice() {
    let (repo, worktree, _bare, registry, id) = push_fixture("seal-names", "swarm/seal-names");
    repo.git(&["checkout", "-q", "-b", "develop"]);
    let token = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    write_file(repo.root(), ".env", "KEY=1\n");
    repo.git(&["add", "-f", ".env"]);
    repo.git(&["commit", "-qm", &format!("holds {token}")]);
    repo.git(&["tag", "-a", "-m", "a tag", "tagged"]);
    repo.git(&["push", "-q", "origin", "develop"]);
    let set = |name: &str, to: &str| {
        let name = format!("refs/remotes/origin/{name}");
        repo.git(&["update-ref", &name, to]);
    };
    set("tagged", "refs/tags/tagged");
    set(token, "develop");
    let latest = "refs/remotes/origin/latest";
    repo.git(&["symbolic-ref", latest, "refs/remotes/origin/develop"]);
    let kind = repo.git(&["cat-file", "-t", "refs/remotes/origin/tagged"]);
    assert_eq!(kind.stdout_trimmed(), "tag", "the control");
    git_in(&worktree, &["merge", "-q", "-m", "take", "origin/develop"]);

    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    let mut names = told(&shown);
    names.sort_unstable();
    assert_eq!(
        names,
        [
            ("origin/[REDACTED]", 1),
            ("origin/develop", 1),
            ("origin/tagged", 1)
        ]
    );
    let [bad] = &shown.unpushed_elsewhere.withheld[..] else {
        panic!("{:?}", shown.unpushed_elsewhere)
    };
    assert_eq!(bad.subject, "holds [REDACTED]");
}

/// The look has an end, and says when it came before the last commit.
#[test]
fn test_more_commits_of_another_branch_than_are_looked_through_are_told() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-end", "swarm/seal-end");
    let head = repo::head_sha(&worktree).unwrap();
    let who = "committer a <a@example.com> 1700000000 +0000\ndata 0\n";
    let first = format!("commit refs/remotes/origin/develop\n{who}from {head}\n\n");
    let other = format!("commit refs/remotes/origin/develop\n{who}\n");
    let import = |commits: String| {
        let import = ["fast-import", "--quiet"];
        let args = crate::git::cli::args_in(&worktree, &import);
        let ran = crate::git::cli::run_with_stdin(&args, commits.as_bytes(), READ_TIMEOUT);
        assert!(ran.unwrap().success());
        git_in(&worktree, &["merge", "-q", "--ff-only", "origin/develop"]);
        preflight(&registry, id, StagingMode::All).unwrap()
    };
    let shown = import(first + &other.repeat(9_998));
    assert_eq!(told(&shown), [("origin/develop", 10_000)]);
    assert!(shown.unpushed_elsewhere.all_read);
    let shown = import(format!(
        "commit refs/remotes/origin/develop\n{who}from refs/remotes/origin/develop^0\n\n"
    ));
    assert_eq!(told(&shown), [("origin/develop", 10_000)]);
    assert!(!shown.unpushed_elsewhere.all_read);
}

/// Of a commit whose trees this clone does not have nobody can say what it holds,
/// so not all were looked through.
#[test]
fn test_a_commit_of_another_branch_without_its_trees_is_not_looked_through() {
    let (repo, worktree, _bare, registry, id) =
        push_fixture("seal-treeless", "swarm/seal-treeless");
    write_file(repo.root(), "d/f.txt", "there\n");
    repo.git(&["checkout", "-q", "-b", "develop"]);
    repo.git(&["add", "d"]);
    repo.git(&["commit", "-qm", "theirs"]);
    repo.git(&["push", "-q", "origin", "develop"]);
    git_in(&worktree, &["merge", "-q", "-m", "take", "origin/develop"]);
    let tree = git_in(&worktree, &["rev-parse", "origin/develop^{tree}"]).stdout_trimmed();
    let object = repo
        .root()
        .join(".git/objects")
        .join(&tree[..2])
        .join(&tree[2..]);
    let mut permissions = std::fs::metadata(&object).unwrap().permissions();
    #[expect(clippy::permissions_set_readonly_false, reason = "a file of this test")]
    permissions.set_readonly(false);
    std::fs::set_permissions(&object, permissions).unwrap();
    std::fs::remove_file(&object).unwrap();
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(told(&shown), [("origin/develop", 1)]);
    assert!(!shown.unpushed_elsewhere.all_read);
}

/// What the thread took over from the base branch waits for nobody, however far
/// `ahead` counts it. It is told, because the push takes it along.
#[test]
fn test_what_the_base_branch_has_does_not_wait() {
    let (repo, worktree, _bare, registry, id) = push_fixture("seal-merge", "swarm/seal-main");
    push(&registry, &RepoLocks::new(), id, Expected::default()).unwrap();
    for n in 0..3 {
        let subject = format!("of others {n}");
        repo.git(&["commit", "-q", "--allow-empty", "-m", &subject]);
    }
    repo.git(&["push", "-q", "origin", "main"]);
    git_in(&worktree, &["merge", "-q", "-m", "take over", "main"]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(shown.ahead, 4);
    assert_eq!(waiting(&shown), [("take over", vec![])]);
    assert!(!shown.unpushed_more);
    assert_eq!(told(&shown), [("origin/main", 3)]);
    assert_eq!(shown.unpushed_elsewhere.waiting, 0);
}

/// A clone without trees gets one from `origin` when it is asked for. A look at
/// the page asks nobody, and says what it does not know.
#[test]
fn test_preflight_fetches_nothing_to_look_into_a_commit() {
    let (repo, worktree, bare, _, _) = push_fixture("seal-lazy", "swarm/seal-lazy");
    git_in(&worktree, &["commit", "-qm", "empty", "--allow-empty"]);
    for n in 0..2 {
        write_file(&worktree, "d/f.txt", &format!("{n}\n"));
        git_in(&worktree, &["add", "-A"]);
        git_in(&worktree, &["commit", "-qm", &format!("f{n}")]);
    }
    git_in(
        &worktree,
        &["push", "-q", "origin", "HEAD:refs/heads/feature"],
    );
    for key in ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"] {
        git_in(&bare, &["config", key, "true"]);
    }
    let bare_path = bare.display().to_string().replace('\\', "/");
    let url = format!("file:///{}", bare_path.trim_start_matches('/'));
    git_in(
        repo.base(),
        &["clone", "-q", "--filter=tree:0", &url, "clone"],
    );
    let clone = repo.base().join("clone");
    let from = "origin/feature";
    git_in(
        &clone,
        &["worktree", "add", "-q", "../cwt", "-b", "swarm/part", from],
    );
    // The branch was merged and deleted, so no ref of `origin` has its commits.
    git_in(&bare, &["update-ref", "-d", "refs/heads/feature"]);
    git_in(&clone, &["fetch", "-q", "--prune", "origin"]);
    let cwt = repo.base().join("cwt");
    for (key, value) in [("user.name", "A"), ("user.email", "a@example.com")] {
        git_in(&cwt, &["config", key, value]);
    }
    write_file(&cwt, "d/f.txt", "2\n");
    git_in(&cwt, &["commit", "-qam", "known"]);
    let mark = repo.base().join("contacted");
    let asks = format!(
        "echo x >> '{}'; git-upload-pack",
        mark.display().to_string().replace('\\', "/")
    );
    git_in(&cwt, &["config", "remote.origin.uploadpack", &asks]);

    let registry = WorkerRegistry::new();
    let base = repo::head_sha(&cwt).unwrap();
    let id = register_at(&registry, &clone, &cwt, "swarm/part", &base);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert!(!mark.exists(), "`origin` was asked");
    let told: Vec<_> = shown
        .unpushed
        .iter()
        .map(|one| (one.subject.as_str(), one.files))
        .collect();
    assert_eq!(told[0], ("known", Some(1)));
    assert_eq!(told.last(), Some(&("feat: work", None)));

    // Nor to look into those that another branch has.
    git_in(&cwt, &["update-ref", "refs/remotes/origin/x", "HEAD^"]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert!(!mark.exists(), "`origin` was asked");
    assert_eq!(waiting(&shown), [("known", vec![])]);
    let there = shown.unpushed_elsewhere;
    assert_eq!(there.branches[0].branch, "origin/x");
    assert!(!there.all_read, "{there:?}");
}

/// Git tells a hook of each change of the index, so one stands for an agent that
/// stages a file just then. Nothing on disk differs from what was shown.
#[test]
fn test_a_file_that_is_staged_meanwhile_stops_the_commit() {
    let (repo, worktree, registry, id) = fixture("seal-index", "swarm/seal-index");
    write_file(&worktree, "new.txt", "new\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    install_hook(
        &repo,
        "post-index-change",
        "#!/bin/sh\n[ -e ../done ] && exit\ngit ls-files --error-unmatch new.txt || exit\necho > ../done\ngit update-index --add --cacheinfo \"100644,$(git rev-parse HEAD:README.md),more.txt\"\n",
    );
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);
    let staged = git_in(&worktree, &["diff", "--cached", "--name-only"]);
    assert_eq!(staged.stdout_trimmed(), "more.txt", "what the other staged");
}

/// A refusal takes back what was staged for the commit, whatever it was, and what
/// was staged before stands as it did.
#[test]
fn test_a_refusal_leaves_the_index_as_it_was() {
    for mode in [StagingMode::All, StagingMode::Staged] {
        let (repo, worktree, registry, id) = fixture("seal-undo", "swarm/seal-undo");
        for path in ["a.txt", "b.txt", "c.txt", "d/e.txt", "f", "marked.txt"] {
            write_file(&worktree, path, "one\ntwo\nthree\n");
        }
        git_in(&worktree, &["add", "-A"]);
        git_in(&worktree, &["commit", "-qm", "files"]);
        // Staged and unstaged, a rename, a folder for a file and a file for a folder.
        write_file(&worktree, "a.txt", "staged\n");
        git_in(&worktree, &["mv", "b.txt", "g.txt"]);
        write_file(&worktree, ".env", "KEY=1\n");
        git_in(&worktree, &["add", "-f", "a.txt", ".env"]);
        git_in(
            &worktree,
            &["update-index", "--assume-unchanged", "marked.txt"],
        );
        if mode == StagingMode::All {
            write_file(&worktree, "a.txt", "later\n");
            std::fs::rename(worktree.join("c.txt"), worktree.join("h.txt")).unwrap();
            std::fs::remove_dir_all(worktree.join("d")).unwrap();
            write_file(&worktree, "d", "a file\n");
            std::fs::remove_file(worktree.join("f")).unwrap();
            write_file(&worktree, "f/new.txt", "in a folder\n");
        }
        let (_, request) = sealed(&registry, id, mode);
        let state = || {
            [
                &["ls-files", "-v", "--stage"][..],
                &["status", "--porcelain=v2", "--untracked-files=all"],
                &["for-each-ref"],
                &["rev-parse", "HEAD"],
            ]
            .map(|args| git_in(&worktree, args).stdout_trimmed())
        };
        let before = state();
        let git_dir = repo::locate(&worktree).unwrap().git_dir;
        let time = || {
            let index = std::fs::metadata(git_dir.join("index")).unwrap();
            index.modified().unwrap()
        };
        let written = time();
        install_hook(&repo, "pre-commit", "#!/bin/sh\necho no >&2\nexit 1\n");
        let refused = commit(&registry, id, &request).unwrap_err();
        assert_eq!(refused.kind, ShipErrorKind::HookFailed);
        assert_eq!(refused.output.as_deref(), Some("no"));
        // Git opens a file that is not older than the index, whatever its size says.
        assert_eq!(time(), written, "{mode:?}");
        assert_eq!(state(), before, "{mode:?}");
        assert!(!git_dir.join("index.lock").exists());

        // The seal is still good, and what follows is a commit like any other.
        install_hook(&repo, "pre-commit", "#!/bin/sh\n");
        let outcome = commit(&registry, id, &request).unwrap();
        assert_eq!(outcome.as_shown, Some(true));
        assert_eq!(skipped_paths(&outcome.skipped), [".env"]);
    }
}

/// `git add -N` of an empty file is an entry like that of `git add`, but for a mark
/// that `git ls-files` does not tell. The one is staged and the other is not.
#[test]
fn test_a_refusal_leaves_a_file_announced_that_was_not_staged() {
    let (repo, worktree, registry, id) = fixture("seal-announced", "swarm/seal-announced");
    write_file(&worktree, "new.txt", "");
    git_in(&worktree, &["add", "-N", "new.txt"]);
    let state = || {
        [&["status", "--porcelain"][..], &["ls-files", "--stage"]]
            .map(|args| String::from_utf8_lossy_owned(git_in(&worktree, args).stdout))
    };
    let before = state();
    assert_eq!(before[0], " A new.txt\n", "the control");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    install_hook(&repo, "pre-commit", "#!/bin/sh\nexit 1\n");
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::HookFailed);
    assert_eq!(state(), before);
}

/// A commit that had nothing to stage has nothing to take back, so the index is left
/// as somebody else has it by then, with the marks that no listing tells.
#[test]
fn test_a_refusal_leaves_an_index_alone_that_the_commit_did_not_change() {
    let (repo, worktree, registry, id) = fixture("seal-alone", "swarm/seal-alone");
    write_file(&worktree, "README.md", "staged\n");
    git_in(&worktree, &["add", "README.md"]);
    let (_, request) = sealed(&registry, id, StagingMode::Staged);
    let announce = "#!/bin/sh\n: > new.txt\ngit add -N new.txt\nexit 1\n";
    install_hook(&repo, "pre-commit", announce);
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::HookFailed);
    let said = String::from_utf8_lossy_owned(git_in(&worktree, &["status", "--porcelain"]).stdout);
    assert_eq!(said, "M  README.md\n A new.txt\n");
}

/// Git can store a file larger than it is on disk, and only what is staged can be
/// measured. The refusal takes it back, so it is not staged, and there is a way on.
#[test]
fn test_a_file_that_git_stores_larger_than_the_limit_is_told_so() {
    let (_repo, worktree, registry, id) = fixture("seal-stored", "swarm/seal-stored");
    let attributes = "*.csv working-tree-encoding=UTF-16LE\n";
    write_file(&worktree, ".gitattributes", attributes);
    write_file(&worktree, "README.md", "changed\n");
    // Two bytes on the disk and three in git.
    let text = "\u{4e2d}".repeat(2_200_000);
    let text: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
    std::fs::write(worktree.join("big.csv"), text).unwrap();
    let staged = || git_in(&worktree, &["diff", "--cached", "--name-only"]).stdout_trimmed();
    let (_, mut request) = sealed(&registry, id, StagingMode::All);
    for _ in 0..2 {
        let refused = commit(&registry, id, &request).unwrap_err();
        assert_eq!(refused.kind, ShipErrorKind::Unknown);
        assert_eq!(
            refused.message,
            "1 File Is Larger Than 5 MB As Git Stores It, So Nothing Was Committed — Commit It By Hand, Or Move The File Listed Below Out Of The Worktree (The Next Commit Then Deletes It, If Git Has It Already), And Read The Changes Again."
        );
        assert_eq!(refused.output.as_deref(), Some("big.csv"));
        assert_eq!(staged(), "");
    }

    // For an older client it stays staged, as the message says then.
    request.expected_seal = None;
    let refused = commit(&registry, id, &request).unwrap_err();
    assert!(
        refused
            .message
            .starts_with("1 Skipped File Is Still Staged")
    );
    assert!(staged().contains("big.csv"));
    git_in(&worktree, &["reset", "-q"]);

    std::fs::rename(worktree.join("big.csv"), worktree.join("../big.csv")).unwrap();
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
}

/// The removal of a credential was shown, and then somebody stages the file again.
#[test]
fn test_a_credential_that_is_staged_meanwhile_stops_the_commit() {
    let (repo, worktree, registry, id) = fixture("seal-key-back", "swarm/seal-key-back");
    track(&worktree, &[(".env", "KEY=1\n")]);
    git_in(&worktree, &["rm", "-q", "--cached", ".env"]);
    write_file(&worktree, ".env", "KEY=2\n");
    write_file(&worktree, "new.txt", "new\n");
    let (shown, request) = sealed(&registry, id, StagingMode::All);
    assert_eq!(skipped_paths(&shown.skipped), [".env"]);
    install_hook(
        &repo,
        "post-index-change",
        "#!/bin/sh\n[ -e ../done ] && exit\ngit ls-files --error-unmatch new.txt || exit\necho > ../done\ngit add -f .env\n",
    );
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed, "{refused:?}");
    let staged = git_in(&worktree, &["diff", "--cached", "--name-only"]);
    assert_eq!(staged.stdout_trimmed(), ".env", "what the other staged");
}

/// An older client gives no seal, and what was staged for it stays, as it did.
#[test]
fn test_a_refusal_without_a_seal_leaves_the_files_staged() {
    let (repo, worktree, registry, id) = fixture("ship-undo-old", "swarm/ship-undo-old");
    write_file(&worktree, "new.txt", "new\n");
    install_hook(&repo, "pre-commit", "#!/bin/sh\nexit 1\n");
    let (_, mut request) = sealed(&registry, id, StagingMode::All);
    request.expected_seal = None;
    commit(&registry, id, &request).unwrap_err();
    let staged = git_in(&worktree, &["diff", "--cached", "--name-only"]);
    assert_eq!(staged.stdout_trimmed(), "new.txt");
}

/// A page shows a staged file as it is on disk, so that counts when it changes
/// while the index is put right, although the commit would not take it.
#[test]
fn test_a_staged_file_that_is_written_meanwhile_stops_the_commit() {
    let (repo, worktree, registry, id) = fixture("seal-disk", "swarm/seal-disk");
    write_file(&worktree, "README.md", "changed\n");
    write_file(&worktree, ".env", "KEY=1\n");
    git_in(&worktree, &["add", "-f", "README.md", ".env"]);
    let (_, request) = sealed(&registry, id, StagingMode::Staged);
    install_hook(
        &repo,
        "post-index-change",
        "#!/bin/sh\ngit ls-files --error-unmatch .env || echo late >> README.md\n",
    );
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Changed);
    let written = std::fs::read_to_string(worktree.join("README.md")).unwrap();
    assert!(written.starts_with("changed\nlate\n"), "{written}");
}

/// The files, the branch and the message are those that were shown, and the
/// commit stands on one that nobody saw.
#[test]
fn test_a_commit_on_another_one_is_not_as_shown() {
    let (repo, worktree, registry, id) = fixture("seal-parent", "swarm/seal-parent");
    write_file(&worktree, "README.md", "changed\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    install_hook(
        &repo,
        "post-commit",
        "#!/bin/sh\n[ -e ../done ] && exit\necho > ../done\ngit commit -q --allow-empty -C HEAD\n",
    );
    let outcome = commit(&registry, id, &request).unwrap();
    let message = outcome.message.unwrap();
    assert!(message.starts_with("feat: as shown\n"), "{message}");
    assert_eq!(outcome.as_shown, Some(false));
}

/// It has no parent to be compared with.
#[test]
fn test_preflight_looks_into_the_first_commit_of_a_branch() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-root", "swarm/seal-root");
    git_in(&worktree, &["checkout", "-q", "--orphan", "swarm/first"]);
    commit_a_key_and_clean_up(&worktree);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(
        waiting(&shown),
        [("clean", vec![]), ("holds a key", vec![".env"])]
    );
}

/// `ignore = all` keeps a submodule out of what git calls changed, and not out of
/// the commit.
#[test]
fn test_preflight_counts_a_submodule_that_git_is_told_to_ignore() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-ignore", "swarm/seal-ignore");
    let lib = with_submodule(&worktree);
    commit_in_submodule(&lib);
    let modules = "[submodule \"lib\"]\n\tpath = lib\n\turl = ./lib\n\tignore = all\n";
    write_file(&worktree, ".gitmodules", modules);
    git_in(&worktree, &["add", "-f", ".gitmodules", "lib"]);
    git_in(&worktree, &["commit", "-qm", "both"]);
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    let both = &shown.unpushed[0];
    assert_eq!((both.subject.as_str(), both.files), ("both", Some(2)));
}

/// With `log.showSignature` git has the signature checked and prints what the
/// program says between the fields that are read here.
#[test]
fn test_a_signature_stands_in_no_field() {
    let (repo, worktree, _bare, registry, id) = push_fixture("seal-sign", "swarm/seal-sign");
    let program = install_hook(
        &repo,
        "gpg",
        "#!/bin/sh\necho \"$*\" >> ../asked\ncase \"$*\" in *--verify*) echo 'gpg: good' >&2; echo '[GNUPG:] GOODSIG 1 A';; *) cat > /dev/null; echo '[GNUPG:] SIG_CREATED ' >&2; echo signature;; esac\n",
    );
    let program = program.display().to_string().replace('\\', "/");
    for (key, value) in [
        ("gpg.program", program.as_str()),
        ("commit.gpgsign", "true"),
        ("log.showSignature", "true"),
    ] {
        git_in(&worktree, &["config", key, value]);
    }
    write_file(&worktree, "README.md", "changed\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    let raw = git_in(&worktree, &["cat-file", "commit", &outcome.sha]);
    assert!(raw.stdout_trimmed().contains("gpgsig signature"));

    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(shown.unpushed[0].sha, outcome.sha);
    assert_eq!(shown.unpushed[0].files, Some(1));
    let asked = std::fs::read_to_string(repo.base().join("asked")).unwrap();
    assert!(!asked.contains("--verify"), "{asked}");
}

/// A message can quote what an agent printed.
#[test]
fn test_a_token_in_a_message_is_not_shown() {
    let (_repo, worktree, _bare, registry, id) = push_fixture("seal-token", "swarm/seal-token");
    let token = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    write_file(&worktree, "README.md", "changed\n");
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let request = CommitRequest {
        message: format!("fix: {token} is out\n\nIt was {token}."),
        ..request
    };
    let outcome = commit(&registry, id, &request).unwrap();
    assert_eq!(outcome.as_shown, Some(true));
    let kept = "fix: [REDACTED] is out\n\nIt was [REDACTED].\n\n";
    assert!(outcome.message.unwrap().starts_with(kept));
    let shown = preflight(&registry, id, StagingMode::All).unwrap();
    assert_eq!(shown.unpushed[0].subject, "fix: [REDACTED] is out");
    assert!(shown.unpushed[0].message.starts_with(kept));
}

/// The bytes that are lost to a letter are not compared, so nobody knows whether
/// the link is still the one that was shown.
#[cfg(unix)]
#[test]
fn test_a_link_whose_target_is_no_text_is_not_committed() {
    use std::os::unix::ffi::OsStrExt;
    let (_repo, worktree, registry, id) = fixture("seal-target", "swarm/seal-target");
    let target = std::ffi::OsStr::from_bytes(b"gone\xff");
    std::os::unix::fs::symlink(target, worktree.join("link")).unwrap();
    let (_, request) = sealed(&registry, id, StagingMode::All);
    let refused = commit(&registry, id, &request).unwrap_err();
    assert_eq!(refused.kind, ShipErrorKind::Unknown);
    assert!(refused.message.starts_with("`link` Could Not Be Read"));
}
