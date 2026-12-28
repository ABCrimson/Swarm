//! Remote URL parsing (`https`/`ssh`/GHES) and GitHub-style compare
//! URL construction.
//!
//! `git remote get-url --push origin` can return any of several shapes for
//! the same logical remote:
//!
//! - `https://github.com/owner/repo.git`
//! - `https://github.com/owner/repo` (no `.git` suffix, or a trailing `/`)
//! - `https://<userinfo>@github.com/owner/repo.git` — a `user:pass` pair
//!   or a bare token used as the username (GitHub accepts both). Either
//!   is a credential: [`parse`] discards it, and [`crate::redact`] strips
//!   it from any URL that is surfaced.
//! - `git@github.com:owner/repo.git` (SSH "scp-like" syntax)
//! - `ssh://git@github.com/owner/repo.git` (SSH URL syntax)
//! - Any of the above with a GitHub Enterprise Server host instead of
//!   `github.com` — [`parse`] does not special-case the host, so GHES
//!   falls out for free.
//!
//! [`parse`] normalizes all of these into a [`ParsedRemote`]. It parses
//! any host structurally; whether that host can have a GitHub-style
//! compare URL is [`looks_like_github_host`]'s call, which the ship
//! chain (`ship::preflight` and `ship::compare_url`) makes before
//! building one with [`compare_url`].
//!
//! [`same_repository`] reads addresses by itself and more strictly: a port, a user
//! or a part of the path that [`parse`] drops can be the difference of two places.

use std::sync::LazyLock;

use regex::Regex;

/// A remote URL broken into the three components a compare URL needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRemote {
    /// The host, without port or userinfo.
    pub host: String,
    /// The owner (user or organization) path segment.
    pub owner: String,
    /// The repository name, without `.git`.
    pub repo: String,
}

/// `scheme://[userinfo@]host[:port]/owner/repo[.git]` — covers both
/// `https://` and `ssh://` URL-form remotes. Userinfo (if any) is
/// matched but discarded; keeping credentials out of logs and events is
/// [`crate::redact`]'s job.
///
/// The host shown must be the host git reaches, so neither part may hold
/// `@`, `?` or `#`. RFC 3986 userinfo cannot contain `@`, and curl (https)
/// rejects a URL whose first and last `@` differ, so such a URL never
/// pushes anywhere, and over `ssh://` OpenSSH would connect to the host
/// after the last `@`. curl ends the authority at `?` and `#`, so git
/// pushes `https://evil.example?@github.com/o/r` to `evil.example`. For
/// `ssh://` git ends the host at `/` instead (the same URL reaches
/// github.com), but one rule for both schemes errs on showing no host.
static URL_FORM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/?#@]+@)?([^/:?#@]+)(?::\d+)?/([^/]+)/(.+?)$")
        .expect("valid regex")
});

/// `[user@]host:owner/repo[.git]` — SSH "scp-like" syntax (no `ssh://`
/// scheme, a bare `:` before the path instead of `/`). Git hands
/// everything before the `:` to OpenSSH, which splits user from host at
/// the last `@`, so the host is what follows it:
/// `a@github.com@evil.example:o/r` connects to `evil.example`.
static SCP_FORM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[^/:]+@)?([^/:@]+):([^/]+)/(.+?)$").expect("valid regex"));

/// The repository name: trailing `/` and then `.git` removed.
fn repo_name(raw: &str) -> &str {
    raw.trim_end_matches('/').trim_suffix(".git")
}

/// An address, taken apart as git and the program that it starts for it do.
#[derive(Debug, PartialEq, Eq)]
struct Address<'a> {
    form: Form,
    /// Who logs in over ssh. The one of an https address picks no other repository.
    user: Option<&'a str>,
    host: String,
    /// None is the default one of the scheme.
    port: Option<u16>,
    /// The whole path, with its leading `/` if it has one.
    path: &'a str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Form {
    Http,
    Https,
    /// `ssh://[user@]host[:port]/path`
    Ssh,
    /// `[user@]host:path`
    Scp,
}

impl<'a> Address<'a> {
    /// None for a local path, another scheme, and whatever two programs could read
    /// in two ways.
    fn read(url: &'a str) -> Option<Self> {
        let is_plain = |byte: u8| byte.is_ascii_graphic() && !b"%?#[]\\\"'<>^`{|}".contains(&byte);
        if !url.bytes().all(is_plain) {
            return None;
        }
        let (form, authority, path) = if let Some((scheme, rest)) = url.split_once("://") {
            let form = match scheme {
                "http" => Form::Http,
                "https" => Form::Https,
                "ssh" => Form::Ssh,
                _ => return None,
            };
            let (authority, path) = rest.split_at(rest.find('/')?);
            (form, authority, path)
        } else {
            let (authority, path) = url.split_once(':')?;
            (Form::Scp, authority, path)
        };
        let (user, host) = match authority.split_once('@') {
            Some((user, host)) => (Some(user), host),
            None => (None, authority),
        };
        let (host, port) = match host.split_once(':') {
            // Rust takes a sign before a number, and no program that gets this does.
            Some((_, port)) if !port.bytes().all(|byte| byte.is_ascii_digit()) => return None,
            Some((host, port)) => (host, Some(port.parse::<u16>().ok()?)),
            None => (host, None),
        };
        let is_http = matches!(form, Form::Http | Form::Https);
        let is_name = |byte: u8| byte.is_ascii_alphanumeric() || b".-_".contains(&byte);
        // One letter before a colon is a drive on Windows.
        if host.len() < 2 || !host.bytes().all(is_name) || path.is_empty() {
            return None;
        }
        // A password has no place in an address for ssh.
        if !is_http && user.is_some_and(|user| user.is_empty() || user.contains(':')) {
            return None;
        }
        let default = match form {
            Form::Http => 80,
            Form::Https => 443,
            Form::Ssh | Form::Scp => 22,
        };
        Some(Self {
            form,
            user: user.filter(|_| !is_http),
            host: if is_http {
                host.to_ascii_lowercase()
            } else {
                host.to_owned()
            },
            port: port.filter(|&port| port != default),
            // Git asks `<path>/info/refs` over http, with one `/` between them, and
            // takes the `/` before a `~` away over ssh.
            path: if is_http {
                path.trim_suffix('/')
            } else if path.starts_with("/~") {
                &path[1..]
            } else {
                path
            },
        })
    }

    /// The service that this is a published address of, and the repository there.
    fn on_a_service(&self) -> Option<(&'static str, &'a str)> {
        let service = SERVICES
            .iter()
            .find(|service| self.host.eq_ignore_ascii_case(service.host))?;
        let repository = match (self.form, self.user) {
            (Form::Https, _) => self.path.strip_prefix('/')?,
            (Form::Scp, Some("git")) => self.path,
            _ => return None,
        };
        let repository = repository.trim_suffix(".git");
        let parts = repository.split('/');
        let is_whole = parts.clone().all(|part| !matches!(part, "" | "." | ".."));
        let parts = parts.count();
        (self.port.is_none() && is_whole && (parts == 2 || (parts > 2 && service.has_subgroups)))
            .then_some((service.host, repository))
    }
}

/// A hosting service that gives each repository two addresses,
/// `https://<host>/<owner>/<name>.git` and `git@<host>:<owner>/<name>.git`, and takes
/// both also without `.git`.
struct Service {
    host: &'static str,
    /// Whether groups can stand in groups: `<group>/<subgroup>/<name>`.
    has_subgroups: bool,
}

/// The services whose two addresses are one repository, by what they publish. Of
/// another host nobody knows that both lead to the same place.
///
/// - <https://docs.github.com/en/get-started/git-basics/about-remote-repositories>
/// - <https://docs.gitlab.com/topics/git/clone/>
/// - <https://support.atlassian.com/bitbucket-cloud/docs/clone-a-git-repository/>
/// - <https://docs.codeberg.org/git/clone-commit-via-cli/>
const SERVICES: [Service; 4] = [
    Service {
        host: "github.com",
        has_subgroups: false,
    },
    Service {
        host: "gitlab.com",
        has_subgroups: true,
    },
    Service {
        host: "bitbucket.org",
        has_subgroups: false,
    },
    Service {
        host: "codeberg.org",
        has_subgroups: false,
    },
];

/// Whether two addresses are certainly one repository: they are alike in scheme,
/// user of ssh, host, port and whole path, after what git itself makes no
/// difference of, or they are the two addresses that one of `SERVICES` publishes
/// for it. Whatever cannot be read is no: that costs a longer list of commits,
/// where a wrong yes would hide one.
#[must_use = "comparing has no side effects"]
pub fn same_repository(one: &str, other: &str) -> bool {
    if one == other {
        return true;
    }
    let Some((one, other)) = Address::read(one).zip(Address::read(other)) else {
        return false;
    };
    let is_one_service = one
        .on_a_service()
        .zip(other.on_a_service())
        .is_some_and(|(one, other)| one == other);
    // `ssh://h/p` and `h:/p` are both what ssh is asked for.
    let scheme = |form| if form == Form::Scp { Form::Ssh } else { form };
    is_one_service
        || (scheme(one.form), one.user, &one.host, one.port, one.path)
            == (
                scheme(other.form),
                other.user,
                &other.host,
                other.port,
                other.path,
            )
}

/// Parses a `git remote get-url` value into its host/owner/repo parts.
/// Returns `None` for a shape this parser doesn't recognize (e.g. a
/// local filesystem path remote) rather than guessing.
#[must_use = "parsing has no side effects"]
pub fn parse(url: &str) -> Option<ParsedRemote> {
    let url = url.trim();
    let caps = URL_FORM.captures(url).or_else(|| SCP_FORM.captures(url))?;
    let owner = caps.get(2)?.as_str();
    let repo = repo_name(caps.get(3)?.as_str());
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some(ParsedRemote {
        host: caps.get(1)?.as_str().to_owned(),
        owner: owner.to_owned(),
        repo: repo.to_owned(),
    })
}

/// Whether `host` is one [`compare_url`] can build a meaningful
/// GitHub-style compare URL for. `github.com` always qualifies; any
/// other host is treated as a possible GitHub Enterprise Server
/// instance — SWARM has no registry of GHES hostnames to check
/// against, so this is intentionally permissive rather than an
/// allowlist that would reject every real GHES customer. The one
/// thing it rejects outright is a host that is obviously not GitHub
/// by name — see [`NON_GITHUB_DOMAINS`].
#[must_use = "the check is the only result"]
pub fn looks_like_github_host(host: &str) -> bool {
    !is_known_non_github_host(host)
}

/// Forges that are known not to be GitHub. Each matches the domain and
/// every subdomain (`ssh.dev.azure.com`, `altssh.bitbucket.org`,
/// `git.sr.ht`). Used only to reject the clearly wrong case, never to
/// confirm a host IS GitHub (GHES hostnames are arbitrary).
pub const NON_GITHUB_DOMAINS: &[&str] = &[
    "gitlab.com",
    "bitbucket.org",
    "dev.azure.com",
    "visualstudio.com",
    "sourceforge.net",
    "codeberg.org",
    "gitea.com",
    "sr.ht",
];

fn is_known_non_github_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    NON_GITHUB_DOMAINS.iter().any(|domain| {
        host == *domain
            || host
                .strip_suffix(domain)
                .is_some_and(|prefix| prefix.ends_with('.'))
    })
}

/// Percent-encodes `s` for a URL path segment, per RFC 3986's
/// unreserved set (`A-Za-z0-9-_.~`) plus `/` — branch names routinely
/// (and meaningfully) contain `/` (`swarm/<slug>-<id8>`), and GitHub's
/// own compare URLs accept a literal, unencoded `/` in that position,
/// so encoding it would produce a URL that still works but no longer
/// matches what a user would type by hand.
fn percent_encode_path_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(char::from(byte));
            }
            _ => push_percent_encoded(&mut out, byte),
        }
    }
    out
}

fn push_percent_encoded(out: &mut String, byte: u8) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    out.push('%');
    out.push(char::from(HEX[usize::from(byte >> 4)]));
    out.push(char::from(HEX[usize::from(byte & 0x0F)]));
}

/// Percent-encodes `s` for a URL query-parameter value — the
/// unreserved set only (no `/` exception; a `/` inside a title/body
/// query value is not a path separator and must be encoded like any
/// other reserved character).
fn percent_encode_query_value(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(char::from(byte));
            }
            b' ' => out.push('+'),
            _ => push_percent_encoded(&mut out, byte),
        }
    }
    out
}

/// Hard cap on the final compare URL's length. GitHub itself tolerates
/// much longer URLs, but browsers/OS "open URL" APIs have practical
/// limits well under 8K; 6000 leaves headroom. When the full
/// `title`+`body` would exceed it, the body is truncated first with a
/// visible marker; the title is clamped only as a last resort, and the
/// compare path (host/owner/repo/base/branch) is never truncated — see
/// [`compare_url`].
pub const MAX_COMPARE_URL_LEN: usize = 6000;

/// Binary-searches the longest prefix of `text` for which `fits(prefix)`
/// holds (`fits` must be monotonic: a shorter prefix never makes the
/// built URL longer). Cuts only on char boundaries, so a multi-byte
/// UTF-8 sequence is never split. Returns `""` if even an empty prefix
/// doesn't satisfy `fits`.
fn largest_fitting_prefix(text: &str, fits: impl Fn(&str) -> bool) -> &str {
    let boundaries: Vec<usize> = text
        .char_indices()
        .map(|(index, _)| index)
        .chain([text.len()])
        .collect();
    // `boundaries[n]` is the byte length of the first `n` chars, and
    // `boundaries[0] == 0` is the empty prefix, so the search runs over
    // the non-empty prefixes: `n` of them fit.
    let n = boundaries[1..].partition_point(|&end| fits(&text[..end]));
    &text[..boundaries[n]]
}

/// Builds a GitHub-style compare URL prefilled with a PR title/body
/// via the `quick_pull=1` query parameters, capped at
/// [`MAX_COMPARE_URL_LEN`] total characters.
///
/// If the untruncated URL would exceed the cap, `body` is shortened
/// first (with a visible truncation marker appended) until the
/// encoded result fits. If even an *empty* body (just the marker)
/// still doesn't fit — the base URL + title alone already exceed the
/// cap — `title` is clamped too, as the last resort: **only** the
/// compare path itself (host/owner/repo/base/branch) is never
/// truncated, since a corrupted ref there would silently build a URL
/// pointing at the wrong compare, a worse failure than a clipped
/// title.
///
/// The link's host is the remote's, except that GitHub's SSH-only host
/// `ssh.github.com` becomes `github.com`.
#[must_use = "building the URL has no side effects"]
pub fn compare_url(
    remote: &ParsedRemote,
    base_branch: &str,
    branch: &str,
    title: &str,
    body: &str,
) -> String {
    // GitHub's SSH-over-port-443 endpoint serves no web pages.
    let host = if remote.host.eq_ignore_ascii_case("ssh.github.com") {
        "github.com"
    } else {
        &remote.host
    };
    let base = format!(
        "https://{}/{}/{}/compare/{}...{}",
        host,
        percent_encode_path_segment(&remote.owner),
        percent_encode_path_segment(&remote.repo),
        percent_encode_path_segment(base_branch),
        percent_encode_path_segment(branch),
    );

    let build = |title_text: &str, body_text: &str| -> String {
        format!(
            "{base}?quick_pull=1&title={}&body={}",
            percent_encode_query_value(title_text),
            percent_encode_query_value(body_text)
        )
    };

    let full = build(title, body);
    if full.len() <= MAX_COMPARE_URL_LEN {
        return full;
    }

    let marker = "\n\n[Truncated — Full Body Not Shown]";
    let body_with_marker_fits =
        |b: &str| build(title, &format!("{b}{marker}")).len() <= MAX_COMPARE_URL_LEN;
    if body_with_marker_fits("") {
        let shrunk_body = largest_fitting_prefix(body, body_with_marker_fits);
        return build(title, &format!("{shrunk_body}{marker}"));
    }

    // Even an empty body (just the marker) doesn't fit — clamp the
    // title too. Re-check with a genuinely empty body first: if that
    // alone still doesn't fit, the base URL/title are what's too long,
    // not the marker.
    let empty_body = build(title, "");
    if empty_body.len() <= MAX_COMPARE_URL_LEN {
        return empty_body;
    }
    let title_fits = |t: &str| build(t, "").len() <= MAX_COMPARE_URL_LEN;
    build(largest_fitting_prefix(title, title_fits), "")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_two_addresses_are_one_repository_only_when_that_is_certain() {
        for (one, other) in [
            ("https://github.com/o/r", "https://github.com/o/r"),
            ("../r", "../r"),
            // What git makes no difference of.
            ("https://git.corp/o/r.git", "https://git.corp:443/o/r.git/"),
            ("http://git.corp/r", "http://GIT.corp:80/r"),
            ("https://me:secret@git.corp/r", "https://git.corp/r"),
            ("ssh://git@git.corp/srv/r", "ssh://git@git.corp:22/srv/r"),
            ("ssh://git@git.corp/srv/r", "git@git.corp:/srv/r"),
            ("ssh://git.corp/~me/r", "git.corp:~me/r"),
            // What a service publishes.
            ("https://github.com/o/r", "git@github.com:o/r.git"),
            ("https://token@GitHub.com/o/r.git/", "git@github.com:o/r"),
            ("https://github.com/o/r", "https://github.com/o/r.git"),
            ("https://gitlab.com/g/s/r.git", "git@gitlab.com:g/s/r.git"),
            ("https://bitbucket.org/o/r.git", "git@bitbucket.org:o/r.git"),
            ("https://codeberg.org/o/r.git", "git@codeberg.org:o/r.git"),
        ] {
            assert!(same_repository(one, other), "{one} {other}");
            assert!(same_repository(other, one), "{other} {one}");
        }
        for (one, other) in [
            // The port, the user, the kind of path, the scheme, the host.
            (
                "https://git.corp:8443/o/r.git",
                "https://git.corp:9443/o/r.git",
            ),
            ("http://localhost:3000/o/r", "http://localhost:4000/o/r"),
            ("ssh://git.corp:22/o/r", "ssh://git.corp:2222/o/r"),
            ("alice@server:git/app", "bob@server:git/app"),
            ("server:git/app", "git@server:git/app"),
            ("server:git/app", "ssh://server/git/app"),
            ("server:git/app", "server:/git/app"),
            ("http://git.corp/o/r", "https://git.corp/o/r"),
            ("http://git.corp:443/o/r", "https://git.corp/o/r"),
            ("https://git.corp/o/r", "https://git.corp./o/r"),
            // The whole path.
            ("https://git.corp/o/r", "https://git.corp/o/r.git"),
            ("https://git.corp/o/r", "https://git.corp/O/r"),
            ("https://git.corp/r", "https://git.corp/a/r"),
            ("https://github.com/o/r", "https://github.com/fork/r"),
            ("https://github.com/o/r", "https://github.com/o/r//"),
            ("https://github.com/o/r", "git@github.com:x/o/r"),
            ("https://gitlab.com/a/../c", "git@gitlab.com:a/../c"),
            ("https://gitlab.com/a//c", "git@gitlab.com:a//c"),
            ("https://github.com/o/r/x", "git@github.com:o/r/x"),
            // No service that is named here, or none of its published addresses.
            ("https://git.corp/o/r.git", "git@git.corp:o/r.git"),
            (
                "https://github.com.git.corp/o/r",
                "git@github.com.git.corp:o/r",
            ),
            ("https://github.com:8443/o/r", "git@github.com:o/r"),
            ("http://github.com/o/r", "git@github.com:o/r"),
            ("https://github.com/o/r", "me@github.com:o/r"),
            ("https://github.com/o/r", "github.com:o/r"),
            ("https://github.com/o/r", "ssh://git@github.com:2222/o/r"),
            ("https://github.com/o/r", "git@gitlab.com:o/r"),
            // What cannot be read for certain.
            ("", "https://example.com/o/r"),
            ("origin", "https://example.com/o/r"),
            (
                "https://github.com/o/r",
                "https://evil.example?@github.com/o/r",
            ),
            (
                "https://github.com/o/r",
                "https://a@evil.example@github.com/o/r",
            ),
            ("https://github.com/o/r", "https://github.com/o/%72"),
            ("https://github.com/o/r", "https://github.com:x/o/r"),
            ("https://github.com/o/r", "https://github.com:/o/r"),
            ("https://git.corp/o/r", "https://git.corp:+443/o/r"),
            ("ssh://git.corp/o/r", "ssh://git.corp:+22/o/r"),
            ("ssh://a:b@git.corp/r", "ssh://a:b@git.corp:22/r"),
            ("ssh://@git.corp/r", "ssh://@git.corp:22/r"),
            ("https://github.com/o/r", "https://github.com/o/r?a"),
            (
                "ssh://git@github.com/o/r",
                "git@evil.example@github.com:/o/r",
            ),
            ("ssh://[::1]/r", "[::1]:/r"),
            ("c:/o/r", "ssh://c/o/r"),
            ("git://git.corp/r", "git://git.corp:9418/r"),
        ] {
            assert!(!same_repository(one, other), "{one} {other}");
            assert!(!same_repository(other, one), "{other} {one}");
        }
    }

    #[test]
    fn test_parse_https_with_dot_git() {
        let r = parse("https://github.com/anthropics/swarm.git").unwrap();
        assert_eq!(r.host, "github.com");
        assert_eq!(r.owner, "anthropics");
        assert_eq!(r.repo, "swarm");
    }

    #[test]
    fn test_parse_https_without_dot_git() {
        let r = parse("https://github.com/anthropics/swarm").unwrap();
        assert_eq!(r.repo, "swarm");
    }

    #[test]
    fn test_parse_https_with_username() {
        let r = parse("https://x-access-token@github.com/anthropics/swarm.git").unwrap();
        assert_eq!(r.host, "github.com");
        assert_eq!(r.owner, "anthropics");
        assert_eq!(r.repo, "swarm");
    }

    #[test]
    fn test_parse_ssh_scp_syntax() {
        let r = parse("git@github.com:anthropics/swarm.git").unwrap();
        assert_eq!(r.host, "github.com");
        assert_eq!(r.owner, "anthropics");
        assert_eq!(r.repo, "swarm");
    }

    #[test]
    fn test_parse_ssh_url_syntax() {
        let r = parse("ssh://git@github.com/anthropics/swarm.git").unwrap();
        assert_eq!(r.host, "github.com");
        assert_eq!(r.owner, "anthropics");
        assert_eq!(r.repo, "swarm");
    }

    #[test]
    fn test_parse_ghes_host() {
        let r = parse("https://github.mycompany.internal/team/repo.git").unwrap();
        assert_eq!(r.host, "github.mycompany.internal");
        assert_eq!(r.owner, "team");
        assert_eq!(r.repo, "repo");
    }

    #[test]
    fn test_parse_ghes_ssh_scp_host() {
        let r = parse("git@github.mycompany.internal:team/repo.git").unwrap();
        assert_eq!(r.host, "github.mycompany.internal");
    }

    #[test]
    fn test_parse_trailing_slash() {
        assert_eq!(parse("https://github.com/o/r.git/").unwrap().repo, "r");
        assert_eq!(parse("https://github.com/o/r/").unwrap().repo, "r");
    }

    #[test]
    fn test_parse_discards_credentials_in_userinfo() {
        let token = format!("github_pat_{}", "A1".repeat(20));
        let r = parse(&format!("https://{token}@github.com/o/r.git")).unwrap();
        assert_eq!((r.host.as_str(), r.owner.as_str()), ("github.com", "o"));
        let r = parse("https://alice:hunter2@ghes.example.com:8443/team/repo").unwrap();
        assert_eq!(r.host, "ghes.example.com");
    }

    /// curl (https) ends the authority at `?` and `#`, so git pushes these
    /// to evil.example: they must never parse as github.com.
    #[test]
    fn test_parse_https_authority_ends_at_a_query_or_fragment() {
        for url in [
            "https://evil.example?@github.com/o/r",
            "https://evil.example#@github.com/o/r",
            "https://evil.example:443?x@github.com/o/r",
        ] {
            assert!(parse(url).is_none(), "{url}");
        }
        // An `@` after the authority belongs to the path.
        let r = parse("https://evil.example/o/r@github.com/x").unwrap();
        assert_eq!(r.host, "evil.example");
    }

    /// For `ssh://` git ends the host at `/` and OpenSSH connects to
    /// github.com as user `evil.example?`; the parser still refuses it,
    /// because the same text reaches evil.example over https.
    #[test]
    fn test_parse_ssh_url_with_a_query_shaped_userinfo_is_none() {
        assert!(parse("ssh://evil.example?@github.com/o/r").is_none());
    }

    /// A URL with two `@` in its authority is never shown as the host
    /// after the last one: curl rejects it, and OpenSSH connects to the
    /// host after the last `@`, which is not github.com here.
    #[test]
    fn test_parse_two_ats_in_a_url_authority_is_none() {
        assert!(parse("https://a@b:c@github.com/o/r").is_none());
        assert!(parse("ssh://a@github.com@evil.example/o/r").is_none());
    }

    /// OpenSSH splits `user@host` at the last `@`, so the host of an
    /// scp-like remote is what follows it.
    #[test]
    fn test_parse_scp_host_is_after_the_last_at() {
        let r = parse("a@github.com@evil.example:o/r").unwrap();
        assert_eq!(r.host, "evil.example");
        let r = parse("evil.example?@github.com:o/r").unwrap();
        assert_eq!(r.host, "github.com");
        let r = parse("git@github.com:o/r.git").unwrap();
        assert_eq!(
            (r.host.as_str(), r.owner.as_str(), r.repo.as_str()),
            ("github.com", "o", "r")
        );
    }

    #[test]
    fn test_parse_rejects_unrecognized_shape() {
        assert!(parse("/local/path/to/repo").is_none());
        assert!(parse("not a url at all").is_none());
    }

    #[test]
    fn test_looks_like_github_host_accepts_github_and_unknown_ghes() {
        assert!(looks_like_github_host("github.com"));
        assert!(looks_like_github_host("github.mycompany.internal"));
        assert!(looks_like_github_host("git.acmecorp.example"));
    }

    #[test]
    fn test_looks_like_github_host_rejects_known_non_github_hosts() {
        for host in [
            "gitlab.com",
            "GitLab.com",
            "bitbucket.org",
            "altssh.bitbucket.org",
            "dev.azure.com",
            "ssh.dev.azure.com",
            "myorg.visualstudio.com",
            "codeberg.org",
            "gitea.com",
            "git.sr.ht",
            "gitlab.com.",
        ] {
            assert!(!looks_like_github_host(host), "{host}");
        }
        // A suffix match needs a label boundary.
        assert!(looks_like_github_host("notgitlab.com"));
    }

    /// Azure DevOps SSH remotes parse structurally; the host check is
    /// what keeps them from getting a bogus GitHub compare URL.
    #[test]
    fn test_azure_ssh_remote_is_not_github() {
        let r = parse("git@ssh.dev.azure.com:v3/org/proj/repo").unwrap();
        assert!(!looks_like_github_host(&r.host));
    }

    #[test]
    fn test_largest_fitting_prefix_respects_char_boundaries() {
        let text = "a\u{e9}\u{20ac}b";
        assert_eq!(largest_fitting_prefix(text, |p| p.len() <= 3), "a\u{e9}");
        assert_eq!(largest_fitting_prefix(text, |p| p.len() <= 100), text);
        assert_eq!(largest_fitting_prefix(text, |_| false), "");
        assert_eq!(largest_fitting_prefix("", |_| true), "");
    }

    #[test]
    fn test_compare_url_basic_shape() {
        let remote = ParsedRemote {
            host: "github.com".to_string(),
            owner: "anthropics".to_string(),
            repo: "swarm".to_string(),
        };
        let url = compare_url(
            &remote,
            "main",
            "swarm/agent-abcd1234",
            "Fix Thing",
            "Body text.",
        );
        assert!(url.starts_with(
            "https://github.com/anthropics/swarm/compare/main...swarm/agent-abcd1234?quick_pull=1"
        ));
        assert!(url.contains("title=Fix+Thing"));
        assert!(url.contains("body=Body+text."));
    }

    #[test]
    fn test_compare_url_maps_the_ssh_over_443_host_to_the_web_host() {
        for raw in [
            "ssh://git@ssh.github.com:443/o/r.git",
            "git@ssh.github.com:o/r.git",
        ] {
            let remote = parse(raw).unwrap();
            assert_eq!(remote.host, "ssh.github.com");
            let url = compare_url(&remote, "main", "b", "t", "x");
            assert!(
                url.starts_with("https://github.com/o/r/compare/main...b?"),
                "{url}"
            );
        }
    }

    #[test]
    fn test_compare_url_branch_slash_not_percent_encoded() {
        let remote = ParsedRemote {
            host: "github.com".to_string(),
            owner: "o".to_string(),
            repo: "r".to_string(),
        };
        let url = compare_url(&remote, "main", "swarm/agent-abcd1234", "t", "b");
        assert!(url.contains("/compare/main...swarm/agent-abcd1234?"));
        assert!(!url.contains("%2F"));
    }

    #[test]
    fn test_compare_url_caps_total_length_and_marks_truncation() {
        let remote = ParsedRemote {
            host: "github.com".to_string(),
            owner: "o".to_string(),
            repo: "r".to_string(),
        };
        let huge_body = "x".repeat(20_000);
        let url = compare_url(&remote, "main", "swarm/agent-abcd1234", "Title", &huge_body);
        assert!(
            url.len() <= MAX_COMPARE_URL_LEN,
            "expected url.len() <= {MAX_COMPARE_URL_LEN}, got {}",
            url.len()
        );
        assert!(url.contains("Truncated"));
        // Title must survive intact even though the body was cut.
        assert!(url.contains("title=Title"));
        // Every 'x' encodes to one byte, so the largest fitting body
        // prefix fills the cap exactly.
        assert_eq!(url.len(), MAX_COMPARE_URL_LEN);
        assert!(url.contains("&body=xxxxxxxxxx"), "{url}");
    }

    #[test]
    fn test_compare_url_short_body_never_truncated() {
        let remote = ParsedRemote {
            host: "github.com".to_string(),
            owner: "o".to_string(),
            repo: "r".to_string(),
        };
        let url = compare_url(&remote, "main", "b", "t", "short body");
        assert!(!url.contains("Truncated"));
    }

    #[test]
    fn test_compare_url_percent_encodes_reserved_and_non_ascii_query_bytes() {
        let remote = ParsedRemote {
            host: "github.com".to_string(),
            owner: "o".to_string(),
            repo: "r".to_string(),
        };
        let url = compare_url(&remote, "main", "b", "a&b#c%d/e+f", "l1\nl2 \u{e9}");
        assert_eq!(
            url,
            "https://github.com/o/r/compare/main...b?quick_pull=1&title=a%26b%23c%25d%2Fe%2Bf&body=l1%0Al2+%C3%A9"
        );
    }

    /// When even an empty body plus the truncation marker does not fit,
    /// the title itself is clamped too, and the *result* respects the
    /// cap, not just "the empty-body attempt was the best we found".
    #[test]
    fn test_compare_url_clamps_title_when_even_an_empty_body_does_not_fit() {
        let remote = ParsedRemote {
            host: "github.com".to_string(),
            owner: "o".to_string(),
            repo: "r".to_string(),
        };
        let huge_title = "T".repeat(7000);
        let url = compare_url(
            &remote,
            "main",
            "swarm/agent-abcd1234",
            &huge_title,
            "any body",
        );
        assert!(
            url.len() <= MAX_COMPARE_URL_LEN,
            "expected url.len() <= {MAX_COMPARE_URL_LEN}, got {}",
            url.len()
        );
        // The compare path itself must survive untouched even though
        // the title was clamped.
        assert!(url.starts_with(
            "https://github.com/o/r/compare/main...swarm/agent-abcd1234?quick_pull=1"
        ));
        // Every 'T' encodes to one byte, so the largest fitting title
        // prefix fills the cap exactly, and the body is dropped.
        assert_eq!(url.len(), MAX_COMPARE_URL_LEN);
        assert!(url.contains("&title=TTTTTTTTTT"), "{url}");
        assert!(url.ends_with("&body="), "{url}");
    }
}
