//! Contract tests for `capabilities/default.json`, the ACL the webview
//! runs under.
//!
//! The opener URL scope is checked with the matcher tauri-plugin-opener
//! evaluates it with (`glob::Pattern::new(url).matches(..)`, in its
//! `scope.rs`), against the URLs `swarm_core::git::remote::compare_url`
//! really builds for the ship chain's "Open Compare Page".

use std::collections::BTreeSet;

use serde_json::Value;
use swarm_core::commands::fs::DENIED_HOME_ENTRIES;
use swarm_core::git::remote::{compare_url, parse};

use crate::commands::{NATIVE_COMMANDS, NOT_WIRED, REGISTRY_COMMANDS};

const CAPABILITY: &str = include_str!("../capabilities/default.json");

/// Every check in this module reads `default.json`, so it must be the
/// whole ACL. `tauri.conf.json` lists no capabilities
/// (`config_contract::no_inline_capabilities`), and tauri-build then
/// compiles in every file under `capabilities/` (its
/// `parse_capabilities("./capabilities/**/*")`): a second file there, or
/// a subdirectory, could grant the main window anything without failing a
/// test here.
#[test]
fn default_json_is_the_only_capability() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
    let mut entries: Vec<String> = std::fs::read_dir(dir)
        .expect("capabilities/ is readable")
        .map(|entry| {
            entry
                .expect("a directory entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    entries.sort();
    assert_eq!(entries, ["default.json"]);
}

fn permissions() -> Vec<Value> {
    let capability: Value = serde_json::from_str(CAPABILITY).expect("capability is valid JSON");
    capability["permissions"]
        .as_array()
        .expect("permissions is an array")
        .clone()
}

fn identifier(permission: &Value) -> &str {
    permission
        .as_str()
        .or_else(|| permission["identifier"].as_str())
        .expect("permission has an identifier")
}

/// The `key` values of the `list` (`allow` or `deny`) scope entries of
/// the permission `id`.
fn scope(id: &str, list: &str, key: &str) -> Vec<String> {
    permissions()
        .iter()
        .filter(|p| identifier(p) == id)
        .flat_map(|p| p[list].as_array().cloned().unwrap_or_default())
        .map(|entry| entry[key].as_str().expect("scope entry value").to_owned())
        .collect()
}

fn url_allowed(url: &str) -> bool {
    scope("opener:allow-open-url", "allow", "url")
        .iter()
        .any(|pattern| {
            glob::Pattern::new(pattern)
                .expect("valid glob")
                .matches(url)
        })
}

/// The compare URL of every remote shape the ship chain supports is
/// openable, GitHub Enterprise Server hosts included: swarm-core builds
/// the same `https://<host>/<owner>/<repo>/compare/...` URL for any host
/// that is not a known non-GitHub forge.
#[test]
fn ship_compare_urls_are_openable() {
    for remote in [
        "https://github.com/ABCrimson/Swarm.git",
        "git@github.com:ABCrimson/Swarm.git",
        "ssh://git@github.com/some-org/some.repo",
        "https://github.example-corp.com/platform/api.git",
        "git@ghe.internal:team/service.git",
    ] {
        let parsed = parse(remote).expect("parses");
        let url = compare_url(
            &parsed,
            "main",
            "swarm/agent-abcd1234",
            "Fix: Handle [Edge] Cases?",
            "Body with * and ? and\nnewlines",
        );
        assert!(url_allowed(&url), "compare URL rejected: {url}");
    }
}

/// Only https pages whose path has a `compare` segment open: no other
/// scheme, and no other kind of page.
#[test]
fn url_scope_admits_nothing_else() {
    for url in [
        "http://github.com/o/r/compare/main...b",
        "https://github.com/o/r/pulls",
        "https://github.com/o/r",
        "file:///etc/passwd",
        "mailto:someone@example.com",
        "javascript:alert(1)//compare/x",
        "swarm://github.com/o/r/compare/main...b",
    ] {
        assert!(!url_allowed(url), "URL scope admitted {url}");
    }
}

/// The scope's actual breadth, a deliberate trade-off: the host is not
/// pinned (GitHub Enterprise Server hosts are arbitrary), and glob's `*`
/// also matches `/`, so an https URL on any host with a `/compare/`
/// segment deeper than two path segments is admitted. The webview only
/// ever passes it the URL `ship_compare_url` built from the repository's
/// own remote.
#[test]
fn url_scope_admits_any_https_compare_page() {
    for url in [
        "https://git.example.org/o/r/compare/main...b",
        "https://example.net/a/b/c/compare/x",
    ] {
        assert!(url_allowed(url), "URL scope rejected {url}");
    }
}

/// Every opener permission carries a scope (no bare `opener:default`,
/// which admits any http(s)/mailto/tel URL and reveals any path), the
/// only one is the compare-page URL scope, no shell or updater
/// permission is granted (the frontend uses neither plugin), and the
/// webview-profile deny set is present. The webview opens no path: an
/// agent can write any file into its worktree (a `run.bat`), and a path
/// scope over the worktrees would let the webview have the OS open it.
/// `open_worker_directory` opens a worker's own worktree directory
/// natively instead, by worker id.
#[test]
fn capability_is_least_privilege() {
    let permissions = permissions();
    let ids: Vec<&str> = permissions.iter().map(identifier).collect();

    for permission in &permissions {
        let id = identifier(permission);
        if id.starts_with("opener:") {
            assert!(
                permission["allow"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty()),
                "{id} is granted without a scope"
            );
        }
        assert!(
            !id.starts_with("shell:"),
            "{id}: the app has no shell plugin"
        );
        assert!(
            !id.starts_with("updater:"),
            "{id}: the frontend never calls plugin:updater"
        );
        assert!(
            !id.starts_with("window-state:"),
            "{id}: window state is driven from Rust only"
        );
    }
    assert!(ids.contains(&"fs:deny-default"));
    let opener: Vec<&str> = ids
        .iter()
        .copied()
        .filter(|id| id.starts_with("opener:"))
        .collect();
    assert_eq!(
        opener,
        ["opener:allow-open-url"],
        "the webview opens compare-page URLs and nothing else"
    );
    assert!(ids.contains(&"allow-open-worker-directory"));
}

/// The webview's whole Tauri core grant is event listening and the
/// inspector shortcut. The page imports only `@tauri-apps/api/core`
/// (`invoke`, `isTauri`, which needs no permission) and
/// `@tauri-apps/api/event` (`listen`, whose unlisten function calls
/// `unlisten`). The runtime's devtools shortcut script invokes the
/// webview plugin's `internal_toggle_devtools`. `core:default` would add
/// every window, menu, tray, path, app, image and resources command, none
/// of which the page calls.
#[test]
fn core_grants_are_events_and_the_devtools_shortcut() {
    let permissions = permissions();
    let mut core: Vec<&str> = permissions
        .iter()
        .map(identifier)
        .filter(|id| id.starts_with("core:"))
        .collect();
    core.sort_unstable();
    assert_eq!(
        core,
        [
            "core:event:allow-listen",
            "core:event:allow-unlisten",
            "core:webview:allow-internal-toggle-devtools",
        ]
    );
}

/// No fs permission grants a static path: the webview reads and writes
/// only what a dialog granted at runtime, and it can neither create
/// directories nor delete or rename anything, which no frontend path
/// needs (a dialog-picked file is written in place). A static `$HOME/**` scope made
/// every file under the home directory readable (dotfiles and credential
/// stores included on Windows, where fs scopes match leading dots) whether
/// or not the user ever opened it.
#[test]
fn fs_access_has_no_static_allow_scope() {
    for permission in permissions() {
        let id = identifier(&permission);
        if id.starts_with("fs:") {
            assert!(
                permission.get("allow").is_none(),
                "{id} grants a static fs scope"
            );
        }
    }
    for denied in ["fs:allow-mkdir", "fs:allow-remove", "fs:allow-rename"] {
        assert!(
            !permissions().iter().any(|p| identifier(p) == denied),
            "{denied} is granted"
        );
    }
}

/// The fs grants name the fs 3.0.0-alpha.3 commands: `readTextFile` and
/// `writeTextFile` are served by `read_file` and `write_file` (the
/// text-file commands and permissions are gone), and `stat` backs the
/// file preview's size check before anything is read.
#[test]
fn fs_grants_are_the_v3_command_set() {
    let mut granted: Vec<&str> = Vec::new();
    let permissions = permissions();
    for permission in &permissions {
        let id = identifier(permission);
        if id.starts_with("fs:allow-") {
            granted.push(id);
        }
    }
    granted.sort_unstable();
    assert_eq!(
        granted,
        [
            "fs:allow-read-dir",
            "fs:allow-read-file",
            "fs:allow-stat",
            "fs:allow-write-file",
        ]
    );
}

/// No `store:` permission is granted. The app registers no store plugin,
/// and tauri-plugin-store, were it brought back, takes a path in its
/// `load` and resolves it against the app data directory with no check
/// (an absolute path or `..` leaves it), so a `store:` grant would read
/// and write JSON files anywhere the process can, past the fs deny list.
/// The webview reaches its three store files through the `store_*` app
/// commands, which take a file from a closed set, never a path. This test
/// reads `default.json` only; [`default_json_is_the_only_capability`] and
/// `config_contract::no_inline_capabilities` keep it the only capability,
/// so no other file or inline entry can grant one.
#[test]
fn no_store_plugin_permission_is_granted() {
    let permissions = permissions();
    let ids: Vec<&str> = permissions.iter().map(identifier).collect();
    assert!(
        !ids.iter().any(|id| id.starts_with("store:")),
        "a store plugin permission is granted: {ids:?}"
    );
    for command in [
        "allow-store-delete",
        "allow-store-entries",
        "allow-store-get",
        "allow-store-save",
        "allow-store-set",
    ] {
        assert!(ids.contains(&command), "{command} is not granted");
    }
}

/// The app's own data directory (the event log, swarmd's token, and the
/// API key's `swarm-secrets.json` fallback on a host without an OS
/// keychain) and every home credential store `read_file` and `write_file`
/// refuse ([`DENIED_HOME_ENTRIES`]) stay out of reach even when a dialog
/// grant covers them, e.g. when the user opens their home directory as a
/// workspace.
#[test]
fn app_data_and_credential_stores_are_denied() {
    let denied = scope("fs:scope", "deny", "path");
    assert!(denied.iter().any(|path| path == "$APPDATA/**"));
    for entry in DENIED_HOME_ENTRIES {
        let file = format!("$HOME/{entry}");
        let directory = format!("{file}/**");
        assert!(
            denied
                .iter()
                .any(|path| *path == file || *path == directory),
            "{file} is not denied"
        );
    }
}

/// The webview may invoke exactly the app commands it calls: each one
/// has an `allow-<command>` grant (the manifest in `build.rs` generates
/// the permission), the [`NOT_WIRED`] registry commands, which no
/// frontend source calls, have none, and no other bare app permission is
/// granted. A command added without a capability entry is not callable,
/// and a stale entry fails the ACL build.
#[test]
fn app_commands_are_granted_one_by_one() {
    let permissions = permissions();
    let bare: Vec<&str> = permissions
        .iter()
        .map(identifier)
        .filter(|id| !id.contains(':'))
        .collect();
    assert!(
        bare.iter().all(|id| id.starts_with("allow-")),
        "a bare app permission other than allow-<command>: {bare:?}"
    );
    let granted: BTreeSet<String> = bare
        .iter()
        .map(|id| id["allow-".len()..].replace('-', "_"))
        .collect();
    let wired: BTreeSet<String> = REGISTRY_COMMANDS
        .iter()
        .chain(NATIVE_COMMANDS)
        .filter(|command| !NOT_WIRED.contains(command))
        .map(|&c| c.to_owned())
        .collect();
    assert!(
        NOT_WIRED
            .iter()
            .all(|command| REGISTRY_COMMANDS.contains(command)),
        "NOT_WIRED names a command the handler does not route: {NOT_WIRED:?}"
    );
    assert_eq!(granted, wired);
}
