//! The oldest Codex that SWARM drives, judged by what the running server says of
//! itself.
//!
//! A Codex ignores a configuration key that it does not know. One that does not know
//! `unified_exec_tty` would give commands their terminals back, and nothing in a
//! session would show it (`super::tier::policy`). So the version is read from the
//! answer to `initialize`, which comes from the program that will run the session.
//! `codex --version` starts another process, which need not find the same program.

/// The first release whose sources read `unified_exec_tty = false` as
/// `super::home` relies on it: a command that wants a terminal is refused, and the
/// input of every other is closed. The key came with 0.154.0-alpha.4, and 0.153.4
/// does not know it (tags of <https://github.com/openai/codex>, read 2026-12-27; every
/// stable release from here to 0.180.0 and 0.181.0-alpha.18 does the same).
const MIN_VERSION: [u64; 3] = [0, 154, 0];

/// The version in a server's user agent, `<client>/<version> (<system>) ...`
/// (`login/src/auth/default_client.rs` in the Codex sources), or `None` when there is
/// none that can be read.
pub(super) fn stated_version(user_agent: &str) -> Option<&str> {
    let (client, rest) = user_agent.split_once('/')?;
    if client.contains('(') {
        // The terminal behind the system can have a version too.
        return None;
    }
    let version = rest.split_whitespace().next()?;
    is_supported(version).map(|_| version)
}

/// Why a Codex of `version` gets no session, or `None` when it does. The same words
/// stand on the page that starts a thread and in the refusal of the start.
pub(super) fn refusal(version: Option<&str>) -> Option<String> {
    let found = match version.map(|version| (version, is_supported(version))) {
        Some((_, Some(true))) => return None,
        Some((version, Some(false))) => format!("Is {version}"),
        Some((_, None)) | None => "Does Not Say Its Version".to_owned(),
    };
    let [major, minor, patch] = MIN_VERSION;
    Some(format!(
        "Swarm Needs Codex {major}.{minor}.{patch} Or Newer. The Codex It Found {found}. Update It \
         With `npm install -g @openai/codex@latest`, Or The Way You Installed It"
    ))
}

/// Whether `version` is [`MIN_VERSION`] or later; `None` when it is no version. A
/// pre-release comes before its release: 0.154.0-alpha.4 is older than 0.154.0, and
/// 0.155.0-alpha.1 is newer.
fn is_supported(version: &str) -> Option<bool> {
    let (version, _build) = version.split_once('+').unwrap_or((version, ""));
    let (release, pre_release) = match version.split_once('-') {
        Some((release, pre_release)) => (release, Some(pre_release)),
        None => (version, None),
    };
    let mut numbers = release.split('.').map(|number| number.parse().ok());
    let release = [numbers.next()??, numbers.next()??, numbers.next()??];
    if numbers.next().is_some() {
        return None;
    }
    Some(release > MIN_VERSION || (release == MIN_VERSION && pre_release.is_none()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_version_is_what_stands_behind_the_client_in_the_user_agent() {
        for (user_agent, version) in [
            (
                "swarm/0.181.0-alpha.18 (Windows 10.0.26300; x86_64) unknown (swarm; 0.14.1)",
                Some("0.181.0-alpha.18"),
            ),
            (
                "Codex Desktop/0.153.4 (Mac OS 26.1; arm64)",
                Some("0.153.4"),
            ),
            ("swarm/0.154.0", Some("0.154.0")),
            ("swarm (Windows 10.0.26300; x86_64) unknown/0.200.0", None),
            ("swarm/ (Windows 10.0.26300; x86_64)", None),
            ("swarm/dev (Windows 10.0.26300; x86_64)", None),
            ("swarm 0.181.0", None),
            ("", None),
        ] {
            assert_eq!(stated_version(user_agent), version, "{user_agent}");
        }
    }

    #[test]
    fn a_pre_release_is_older_than_its_release_and_newer_than_the_one_before() {
        for (version, supported) in [
            ("0.153.4", Some(false)),
            ("0.153.999", Some(false)),
            ("0.154.0-alpha.4", Some(false)),
            ("0.154.0", Some(true)),
            ("0.154.0+build.1", Some(true)),
            ("0.154.1-alpha.1", Some(true)),
            ("0.155.0-alpha.1", Some(true)),
            ("1.0.0", Some(true)),
            ("0.154", None),
            ("0.154.0.1", None),
            ("v0.154.0", None),
            ("", None),
        ] {
            assert_eq!(is_supported(version), supported, "{version}");
            let refused = supported != Some(true);
            assert_eq!(refusal(Some(version)).is_some(), refused, "{version}");
        }
        assert!(refusal(None).is_some());
    }
}
