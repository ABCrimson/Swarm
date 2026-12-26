//! Secret redaction and size capping for any text that can reach a log
//! line, a persisted `SwarmEvent` or a UI toast: git stderr, provider CLI
//! stderr and probe output, tool-call targets, terminal input previews, the
//! messages a person sends to an agent.
//! [`crate::git::cli`] applies [`sanitize`] to every git stderr
//! ([`crate::git::cli::GitOutput::stderr`]); git stdout stays raw, so a
//! caller that echoes it sanitizes it.
//!
//! # Why this exists
//!
//! `git`'s stderr can echo a remote URL with embedded credentials —
//! `https://user:pass@host/…`, or a bare token used as the username
//! (`https://ghp_…@github.com/…`, which GitHub accepts) — and a failed
//! push against a token-authenticated remote can echo the token itself.
//! None of that may leave the process boundary: not into `tracing`, not
//! onto `swarm://events`, not into a `ShipError.message` or
//! `ShipError.output` a user reads.
//!
//! # Ordering: redact first, then truncate
//!
//! Truncating first could cut a secret in half at the size boundary,
//! leaving a fragment that no longer matches any pattern. Redacting the
//! full text first is the only order that cannot leak a fragment.

use std::sync::LazyLock;

use regex::{Captures, Regex};

/// Hard cap, in bytes, on any git output string surfaced past this
/// module — a defense against pathological output size, not a display
/// concern.
pub const MAX_OUTPUT_BYTES: usize = 8 * 1024;

const REDACTED: &str = "[REDACTED]";

/// URL userinfo: `scheme://<userinfo>@`. Every userinfo is redacted —
/// `user:pass` and a bare token-as-username alike — except the
/// conventional, secret-free SSH user `git` (`ssh://git@host/…`).
///
/// The userinfo runs to the last `@` before `/`, `?`, `#` or whitespace.
/// The last `@`, because a password can hold a literal `@` and all of it
/// is secret. Not past `?` or `#`, because curl ends the authority there:
/// in `https://evil.example?@github.com/o/r` git pushes to `evil.example`,
/// and redacting that as a userinfo would leave the URL reading as a push
/// to github.com.
///
/// Some JSON writers escape the slashes (`https:\/\/…`).
static URL_USERINFO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?-u:\b)([a-z][a-z0-9+.-]*:(?:\\*/){2})([^\s/?#]+)@").expect("valid regex")
});

/// Bare credential tokens, by issuer prefix:
///
/// - GitHub classic tokens: `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`
/// - GitHub fine-grained personal access tokens: `github_pat_`
/// - GitLab personal access tokens: `glpat-`
/// - Anthropic API keys: `sk-ant-`
/// - OpenAI-style secret keys: `sk-`, `sk-proj-`, `sk-svcacct-`
/// - AWS access key ids: `AKIA` + 16, and temporary (STS) ones: `ASIA` + 16
/// - Google API keys: `AIza` + 35
/// - Google OAuth access tokens: `ya29.` + 20 or more
/// - npm access tokens: `npm_` + 36
/// - PyPI API tokens: `pypi-AgE…` (the macaroon every token encodes starts
///   so; `pypi-` alone would match kebab-case names)
/// - Slack tokens: `xoxb-`, `xoxp-` and the other `xox?-` kinds, and the
///   app-level `xapp-<digit>-`
/// - Hugging Face access tokens: `hf_` + 30 or more
///
/// (`Bearer` tokens and `Basic` credentials have no prefix of their own:
/// see [`BEARER`] and [`BASIC`]. A JSON Web Token is [`JWT`].)
///
/// No shape here may live on, unfinished, over a run of letters of any length:
/// each match inside that run would read the rest of it again.
///
/// The distinctive prefixes match anywhere — a token glued to the text
/// before it is still a token. Only the generic `sk-` form, the AWS key
/// ids and the short `ya29.`, `xox?-`, `xapp-` and `hf_` prefixes must
/// begin at a [`BOUNDARY`] or after a [`COLOUR`], so `task-…`, `risk-…` or
/// `shelf_…` never match. Right after an underscore (`OPENAI_sk-proj-…`) or an
/// [`ESCAPE`] they are known too, but `sk-` and `xox?-` only where the rest
/// cannot be words with hyphens between them: a language file is
/// `messages_sk-…`, and a Windows path can hold `\tsk-…`.
///
/// A token that a line wrap breaks in two is not recognised: neither half
/// has the shape.
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    let shapes = [
        "(",
        BOUNDARY,
        "|",
        COLOUR,
        ")(?:",
        r"sk-[A-Za-z0-9_-]{20,}",
        r"|AKIA[0-9A-Z]{16}(?-u:\b)",
        // STS temporary key ids share AKIA's shape, so they share its boundary.
        r"|ASIA[0-9A-Z]{16}(?-u:\b)",
        // Google OAuth access tokens.
        r"|ya29\.[0-9A-Za-z_-]{20,}",
        r"|xox[a-z]-[A-Za-z0-9-]{10,}",
        r"|xapp-[0-9]-[A-Za-z0-9-]{10,}",
        r"|hf_[A-Za-z0-9]{30,}",
        ")",
        // Glued to a name by an underscore, or right behind an escape.
        "|(_|",
        ESCAPE,
        ")(?:",
        r"sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}",
        r"|sk-(?:[a-z0-9]+-){0,3}[A-Za-z0-9]{32,}[A-Za-z0-9_-]*",
        r"|A[KS]IA[0-9A-Z]{16}(?-u:\b)",
        r"|ya29\.[0-9A-Za-z_-]{20,}",
        r"|xox[a-z]-[0-9][A-Za-z0-9-]{9,}",
        r"|xapp-[0-9]-[A-Za-z0-9-]{10,}",
        r"|hf_[A-Za-z0-9]{30,}",
        ")",
        r"|gh[pousr]_[A-Za-z0-9]{20,}",
        r"|github_pat_[A-Za-z0-9_]{22,}",
        r"|glpat-[A-Za-z0-9_-]{20,}",
        r"|sk-ant-[A-Za-z0-9_-]{10,}",
        // Google API keys: fixed 39-character shape behind a fixed prefix.
        r"|AIza[0-9A-Za-z_-]{35}",
        r"|npm_[A-Za-z0-9]{36}",
        r"|pypi-AgE[A-Za-z0-9_-]{16,}",
    ];
    Regex::new(&shapes.concat()).expect("valid regex")
});

/// JSON Web Tokens: header, payload and signature, of which the header is JSON
/// in base64url and so starts `eyJ`. A name can hold those letters too
/// (`MoneyJournalEntry`), so inside a word the payload must begin as a JSON object
/// does too: a brace, then the quote of its first name (`eyA`, `eyI`, `eyJ` or
/// `eyL`, by what the name begins with), or a space, a tab or a line break (`eyA`,
/// `ewk`, `ewo` or `ew0`). An encrypted token has no such payload, and is known
/// only where a word can begin. A pattern of its own, because a
/// header with no dot behind it lives to the end of its run (see [`TOKEN`]). It
/// goes before that one, whose shapes the letters of a token can spell.
static JWT: LazyLock<Regex> = LazyLock::new(|| {
    let start = START.concat();
    let shape = [
        r"eyJ[A-Za-z0-9_-]{10,}\.e(?:y[AIJL]|w[0ko])[A-Za-z0-9_-]{7,}\.[A-Za-z0-9_-]{10,}",
        "|(?:",
        &start,
        "|(_))",
        r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
    ];
    Regex::new(&shape.concat()).expect("valid regex")
});

/// What stands before the first letter of a word. The patterns take it in, and
/// a replacement puts it back, because `regex` runs a Unicode `\b` on its slow
/// engine wherever the text is not ASCII. An ASCII one would find a word in the
/// middle of `Gdańsk-…`; it is only for the end of a key id, which is ASCII, and
/// the scheme of a URL.
const BOUNDARY: &str = r"^|\W";

/// An escape that ends in a letter or a digit and so hides the boundary behind
/// it. Text inside JSON has `\n`, `\t` or `\u003d` there (with more backslashes
/// where JSON holds JSON), a URL has `%3D`.
const ESCAPE: &str = r"\\+(?:[bfnrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})|%[0-9A-Fa-f]{2}";

/// The colour of a terminal line, `ESC[31m`, with its escape character as it is
/// or escaped. Without one it is a bracket before a word: `[msk-…]`.
const COLOUR: &str = r"(?:\x1b|\\+(?:u001[bB]|x1[bB]|033|e))\[[0-9;]*m";

/// Where a word can begin.
const START: [&str; 7] = ["(", BOUNDARY, "|", COLOUR, "|", ESCAPE, ")"];

/// White space, as it is or escaped as [`ESCAPE`] says.
const GAP: &str = r"(?:\s|\\+[nrt]|%(?:20|09|0[AaDd]))";

/// `Authorization: Bearer <token>` credentials of any issuer. The scheme
/// word stays so the line still reads as a header; only the token goes.
static BEARER: LazyLock<Regex> = LazyLock::new(|| {
    let start = START.concat();
    let shape = ["(?i)", &start, "(Bearer", GAP, r"+)[A-Za-z0-9._~+/=-]{16,}"];
    Regex::new(&shape.concat()).expect("valid regex")
});

/// `Authorization: Basic <base64 user:password>` credentials, also in the
/// quoted form of a JSON or dict header, whose quotes are
/// backslash-escaped inside a double-quoted shell argument. The header
/// name is required, because `Basic` is an ordinary word; it stays, with
/// the scheme.
static BASIC: LazyLock<Regex> = LazyLock::new(|| {
    let start = START.concat();
    let shape = [
        "(?i)",
        &start,
        r#"(Authorization\\*["']?"#,
        GAP,
        "*:",
        GAP,
        r#"*\\*["']?Basic"#,
        GAP,
        r"+)[A-Za-z0-9+/=]{8,}",
    ];
    Regex::new(&shape.concat()).expect("valid regex")
});

/// Redacts every recognized secret in `input`, replacing it with
/// `[REDACTED]`. A redacted URL keeps its scheme and the trailing `@`
/// (`https://[REDACTED]@github.com/…`) so it still reads as a URL.
#[must_use = "returns a new value; the input is unchanged"]
pub fn redact(input: &str) -> String {
    let without_userinfo = URL_USERINFO.replace_all(input, |caps: &Captures<'_>| {
        if caps[2].eq_ignore_ascii_case("git") {
            caps[0].to_owned()
        } else {
            format!("{}{REDACTED}@", &caps[1])
        }
    });
    let without_jwts = JWT.replace_all(&without_userinfo, format!("${{1}}${{2}}{REDACTED}"));
    let without_tokens = TOKEN.replace_all(&without_jwts, format!("${{1}}${{2}}{REDACTED}"));
    let keep_scheme = format!("${{1}}${{2}}{REDACTED}");
    let without_bearer = BEARER.replace_all(&without_tokens, &keep_scheme);
    BASIC
        .replace_all(&without_bearer, &keep_scheme)
        .into_owned()
}

/// Caps `input` at roughly `max_bytes`, keeping its head **and** its
/// tail — git and its hooks print progress first and the failing line
/// last, so the tail is usually the part that explains the error. Cuts
/// only on UTF-8 char boundaries and marks how many bytes were dropped.
/// A no-op when `input` already fits.
#[must_use = "returns a new value; the input is unchanged"]
pub fn truncate(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_owned();
    }
    let head_end = input.floor_char_boundary(max_bytes / 2);
    let tail_start = input.ceil_char_boundary(input.len() - (max_bytes - max_bytes / 2));
    format!(
        "{}\n... [truncated {} bytes] ...\n{}",
        &input[..head_end],
        tail_start - head_end,
        &input[tail_start..]
    )
}

/// The longest start of `input` that fits in `max_bytes` and ends on a UTF-8
/// character, and whether anything was cut off.
#[must_use = "returns the part to keep; the input is unchanged"]
pub fn head(input: &str, max_bytes: usize) -> (&str, bool) {
    let end = input.floor_char_boundary(max_bytes);
    (&input[..end], end < input.len())
}

/// The full choke-point transform: redact secrets against the complete
/// text, then [`truncate`] to [`MAX_OUTPUT_BYTES`]. See the module doc
/// for why that order.
#[must_use = "returns a new value; the input is unchanged"]
pub fn sanitize(input: &str) -> String {
    truncate(&redact(input), MAX_OUTPUT_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_head_cuts_on_a_character() {
        assert_eq!(head("abc", 3), ("abc", false));
        assert_eq!(head("abcd", 3), ("abc", true));
        assert_eq!(head("aé", 2), ("a", true));
        assert_eq!(head("", 0), ("", false));
    }

    #[test]
    fn test_redacts_url_credentials() {
        let input = "fatal: unable to access 'https://alice:hunter2@github.com/org/repo.git/'";
        let out = redact(input);
        assert!(!out.contains("alice"));
        assert!(!out.contains("hunter2"));
        assert!(out.contains("https://[REDACTED]@github.com"));
    }

    #[test]
    fn test_redacts_a_bare_token_used_as_the_url_username() {
        let token = format!("github_pat_11ABCDEFG0{}", "x".repeat(40));
        let input = format!("To https://{token}@github.com/o/r.git");
        let out = redact(&input);
        assert!(!out.contains(&token), "{out}");
        assert!(out.contains("https://[REDACTED]@github.com/o/r.git"));

        // An opaque, prefix-less token as the username is redacted too.
        let out = redact("https://abc123opaque@git.example.com/o/r.git");
        assert!(!out.contains("abc123opaque"), "{out}");
    }

    /// curl ends the authority at `?` and `#`, so the text before such an
    /// `@` is the host git pushes to, not a userinfo: redacting it would
    /// leave the URL reading as a push to the host after the `@`.
    #[test]
    fn test_keeps_a_host_that_a_query_or_fragment_ends() {
        for url in [
            "https://evil.example?@github.com/o/r",
            "https://evil.example#@github.com/o/r",
        ] {
            assert_eq!(redact(url), url);
        }
    }

    /// A password with a literal `@` is redacted whole, up to the last
    /// `@` of the authority.
    #[test]
    fn test_redacts_a_userinfo_that_contains_an_at() {
        let out = redact("fatal: unable to access 'https://user:p@ss@github.com/o/r/'");
        assert_eq!(
            out,
            "fatal: unable to access 'https://[REDACTED]@github.com/o/r/'"
        );
        assert!(!out.contains("ss@"), "{out}");
    }

    #[test]
    fn test_keeps_the_conventional_ssh_git_user() {
        let input = "ssh://git@github.com/org/repo.git";
        assert_eq!(redact(input), input);
        // scp-like syntax has no scheme and no credential shape at all.
        assert_eq!(
            redact("git@github.com:org/repo.git"),
            "git@github.com:org/repo.git"
        );
    }

    // Split so secret scanning never matches the documentation example key.
    #[test]
    fn test_redacts_every_token_shape() {
        let tokens = [
            format!("ghp_{}", "a".repeat(36)),
            format!("gho_{}", "a".repeat(36)),
            format!("ghu_{}", "a".repeat(36)),
            format!("ghs_{}", "a".repeat(36)),
            format!("ghr_{}", "a".repeat(36)),
            format!("github_pat_{}", "B1_".repeat(25)),
            format!("glpat-{}", "c".repeat(20)),
            "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789".to_owned(),
            format!("sk-proj-{}", "d".repeat(40)),
            format!("sk-{}", "e".repeat(48)),
            concat!("AKIA", "IOSFODNN7EXAMPLE").to_owned(),
        ];
        for token in tokens {
            let out = redact(&format!("remote: invalid credential {token} rejected"));
            assert!(
                !out.contains(&token),
                "expected {token} to be redacted: {out}"
            );
            assert!(out.contains(REDACTED));
        }
    }

    #[test]
    fn test_redacts_aws_temporary_key_ids() {
        let id = concat!("ASIA", "IOSFODNN7EXAMPLE");
        let out = redact(&format!("export AWS_ACCESS_KEY_ID={id} # set"));
        assert_eq!(out, "export AWS_ACCESS_KEY_ID=[REDACTED] # set");
        // Wrong length or glued to a longer word: not a key id.
        for clean in [
            "ASIAIOSFODNN7EXAMPL",
            concat!("ASIA", "IOSFODNN7EXAMPLES"),
            concat!("BASIA", "IOSFODNN7EXAMPLE"),
        ] {
            assert_eq!(redact(clean), clean);
        }
    }

    #[test]
    fn test_redacts_google_api_keys() {
        let key = format!("AIza{}", "Sy-_9".repeat(7));
        let out = redact(&format!("request to ?key={key}&alt=json failed"));
        assert_eq!(out, "request to ?key=[REDACTED]&alt=json failed");
        // Too short to be a key.
        let short = format!("AIza{}", "a".repeat(34));
        assert_eq!(redact(&short), short);
    }

    #[test]
    fn test_redacts_google_oauth_access_tokens() {
        let token = format!("ya29.{}", "a0Af_-".repeat(10));
        let out = redact(&format!("token {token} expired"));
        assert_eq!(out, "token [REDACTED] expired");
        // Too short, and not at a word boundary.
        for clean in ["ya29.short", "pya29.aaaaaaaaaaaaaaaaaaaaaaaa"] {
            assert_eq!(redact(clean), clean);
        }
    }

    #[test]
    fn test_redacts_json_web_tokens() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r";
        let out = redact(&format!("jwt={jwt};"));
        assert_eq!(out, "jwt=[REDACTED];");
        // Two segments only, or segments too short: not a JWT.
        for clean in [
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0",
            "eyJhbGci.eyJzdWIi.sig",
        ] {
            assert_eq!(redact(clean), clean);
        }
    }

    /// Any name can hold `eyJ`, and members of ten letters are ordinary.
    #[test]
    fn test_keeps_member_names_that_look_like_a_json_web_token() {
        for clean in [
            "MoneyJournalEntry.totalAmount.currencyCode",
            "import keyJoinBuilder.compositeKeys.innerJoinTable",
            r"\tmoneyJournalEntry.totalAmount.currencyCode",
        ] {
            assert_eq!(redact(clean), clean);
        }
        // Glued to a word, a token is known by its payload; an encrypted one has
        // none, and is known where a word can begin.
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r";
        let jwe = "eyJhbGciOiJSU0EtT0FFUCJ9.OKOawDo13gRp2ojaHV7LFpZcgV7T6DVZKTyKOMTYUmKoTCVJRgckCL9kiMT03JGe";
        assert_eq!(redact(&format!("token{jwt}")), "token[REDACTED]");
        for before in ["", "jwt=", "ID_", r"\n", "%3D", "é "] {
            assert_eq!(
                redact(&format!("{before}{jwe}.48V1_ALb6US04U3b")),
                format!("{before}[REDACTED]")
            );
        }
    }

    /// The claims are JSON as their issuer spells it: a member may stand behind
    /// white space, and its name may begin with any character.
    #[test]
    fn test_redacts_a_json_web_token_in_a_word_whatever_its_claims_begin_with() {
        let claims = [
            r#"{"sub":"1234567890"}"#,
            r#"{"1":"1234567890"}"#,
            r#"{"é":"1234567890"}"#,
            r#"{ "sub" : "1234567890" }"#,
            "{\t\"sub\": \"1234567890\" }",
            "{\n  \"sub\": \"1234567890\"\n}",
            "{\r\n  \"sub\": \"1234567890\"\r\n}",
        ];
        for claims in claims {
            let payload = base64_url(claims.as_bytes());
            let jwt = format!("eyJhbGciOiJIUzI1NiJ9.{payload}.dBjftJeZ4CVPmB92K27uhbUJU1p1r");
            for before in ["token", "9", " "] {
                assert_eq!(
                    redact(&format!("{before}{jwt};")),
                    format!("{before}[REDACTED];"),
                    "{claims:?}"
                );
            }
        }
    }

    /// `bytes` in base64url without padding.
    fn base64_url(bytes: &[u8]) -> String {
        const DIGITS: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        bytes
            .chunks(3)
            .flat_map(|chunk| {
                let bits = (0..3).fold(0_usize, |bits, at| {
                    bits << 8 | usize::from(chunk.get(at).copied().unwrap_or(0))
                });
                (0..=chunk.len()).map(move |at| char::from(DIGITS[bits >> (18 - 6 * at) & 63]))
            })
            .collect()
    }

    #[test]
    fn test_redacts_bearer_tokens_and_keeps_the_scheme_word() {
        let out = redact("Authorization: Bearer abc123.DEF-456_ghi~789+jkl/mno= rejected");
        assert_eq!(out, "Authorization: Bearer [REDACTED] rejected");
        let out = redact("authorization: bearer   0123456789abcdef0123");
        assert_eq!(out, "authorization: bearer   [REDACTED]");
        // Prose and short values are not credentials.
        for clean in [
            "the Bearer of bad news",
            "Bearer short",
            "Bearer\tdeadbeef",
            "Bearers 0123456789abcdef0123",
        ] {
            assert_eq!(redact(clean), clean);
        }
    }

    #[test]
    fn test_redacts_basic_credentials_and_keeps_the_header() {
        let b64 = "dXNlcjpodW50ZXIyaHVudGVyMg==";
        for (header, masked) in [
            (
                format!("Authorization: Basic {b64}"),
                "Authorization: Basic [REDACTED]",
            ),
            (
                format!("AUTHORIZATION: basic {b64}"),
                "AUTHORIZATION: basic [REDACTED]",
            ),
            (
                format!(r#"{{"Authorization": "Basic {b64}"}}"#),
                r#"{"Authorization": "Basic [REDACTED]"}"#,
            ),
            (
                format!(r#"{{\"Authorization\": \"Basic {b64}\"}}"#),
                r#"{\"Authorization\": \"Basic [REDACTED]\"}"#,
            ),
        ] {
            assert_eq!(redact(&header), masked);
        }
        for clean in ["the Basic of it", "Authorization: Basic auth"] {
            assert_eq!(redact(clean), clean);
        }
    }

    /// The tokens are assembled here so secret scanning never matches them.
    #[test]
    fn test_redacts_registry_slack_and_hugging_face_tokens() {
        for token in [
            format!("npm_{}", "a1B2".repeat(9)),
            format!("pypi-AgE{}", "Ic-_".repeat(20)),
            format!("xoxb-{}", "123456789012-".repeat(3)),
            format!("xoxp-{}", "123456789012-".repeat(3)),
            format!("xapp-1-{}", "A0123456789-".repeat(3)),
            format!("hf_{}", "aB".repeat(17)),
        ] {
            assert_eq!(
                redact(&format!("token {token} rejected")),
                "token [REDACTED] rejected"
            );
        }
        // Too short, a kebab-case name, and not at a word boundary.
        for clean in [
            format!("npm_{}", "a".repeat(35)),
            format!("pypi-publish-{}", "some-long-".repeat(5)),
            format!("shelf_{}", "a".repeat(34)),
        ] {
            assert_eq!(redact(&clean), clean);
        }
    }

    /// Text inside JSON, a URL or a coloured terminal line has escapes that end
    /// in a letter or a digit, right before what they set apart.
    #[test]
    fn test_redacts_what_follows_an_escape() {
        let credentials = [
            format!("sk-{}", "e".repeat(48)),
            concat!("AKIA", "IOSFODNN7EXAMPLE").to_owned(),
            concat!("ASIA", "IOSFODNN7EXAMPLE").to_owned(),
            format!("ya29.{}", "a0Af_-".repeat(10)),
            format!("xoxb-{}", "123456789012-".repeat(3)),
            format!("xapp-1-{}", "A0123456789-".repeat(3)),
            format!("hf_{}", "aB".repeat(17)),
            format!("ghp_{}", "a".repeat(36)),
        ];
        for before in [
            r"\n",
            r"\t",
            r"\r\n",
            r"\\n",
            r"\u001b",
            r"\x3d",
            "%3D",
            "%0a",
            "\u{1b}[1;31m",
            r"\u001b[0m",
        ] {
            for credential in &credentials {
                assert_eq!(
                    redact(&format!(r"key:{before}{credential}\nnext")),
                    format!(r"key:{before}[REDACTED]\nnext")
                );
            }
            assert_eq!(
                redact(&format!("a{before}Bearer 0123456789abcdef0123")),
                format!("a{before}Bearer [REDACTED]")
            );
            assert_eq!(
                redact(&format!("a{before}Authorization: Basic dXNlcjpodW50ZXIy")),
                format!("a{before}Authorization: Basic [REDACTED]")
            );
        }
        // A letter after a backslash that is no escape, and names that only
        // look like a prefix once such a letter is taken for one.
        for clean in [
            r"C:\repos\task-abcdefghijklmnopqrstuvwxyz0123",
            r"C:\risk-abcdefghijklmnopqrstuvwxyz0123",
            r"C:\ask-abcdefghijklmnopqrstuvwxyz0123",
            "100%task-abcdefghijklmnopqrstuvwxyz0123",
            "50%desk-lamp-with-usb-charger",
            r"..\tsk-scheduler-worker-pool-main",
            r"D:\repos\nsk-cluster-production-east-1",
            r"D:\bsk-cluster-production-east-1",
            r"C:\u0041sk-aaaaaaaaaaaaaaaaaaaaaaaa",
            "[msk-cluster-production-east-1]",
            "see [msk-connect-worker-config] for the cluster",
            "[msk-bootstrap-servers-for-kafka](docs/msk.md)",
            "[0;msk-aaaa-bbbb-cccc-dddd-eeee]",
        ] {
            assert_eq!(redact(clean), clean);
        }
    }

    /// A letter is a letter in every script: a token behind one begins no word,
    /// and one behind a mark or a space does.
    #[test]
    fn test_a_word_begins_where_no_letter_of_any_script_is_before_it() {
        let key = format!("sk-{}", "e".repeat(48));
        for before in ["", "é ", "«", "…", "\u{1f511}", "ключ:"] {
            assert_eq!(
                redact(&format!("{before}{key}")),
                format!("{before}[REDACTED]")
            );
        }
        for clean in [
            "Gdańsk-to-warsaw-train-schedule",
            r"Gda\u0144sk-to-warsaw-train-schedule",
            "éAuthorization: Basic dXNlcjpodW50ZXIy",
        ] {
            assert_eq!(redact(clean), clean);
        }
    }

    /// `regex` has no fast engine for a Unicode `\b` in text that is not ASCII:
    /// 1 MiB then takes some 130 ms, where the five patterns take 5.
    #[test]
    fn test_no_pattern_has_a_unicode_word_boundary() {
        for pattern in [&URL_USERINFO, &JWT, &TOKEN, &BEARER, &BASIC] {
            let rest = pattern.as_str().replace(r"(?-u:\b)", "");
            assert!(!rest.contains(r"\b"), "{rest}");
        }
    }

    /// A candidate that lives to the end of the text has every other match
    /// inside it scan that end again. The words an adapter kept are redacted with
    /// its session locked, and an agent can print any of these.
    #[test]
    fn test_takes_time_in_proportion_to_the_text() {
        use std::time::{Duration, Instant};

        let letters = "a".repeat(36);
        for unit in [
            format!("eyJnpm_{letters}"),
            format!("eyJAIza{letters}"),
            format!("eyJ.ghp_{letters}"),
            "eyJaaaaaaaaaa.".to_owned(),
            "_eyJaaaaaaaaaa".to_owned(),
            "MoneyJournalEntry.totalAmount.".to_owned(),
            format!("_sk-a-npm_{letters}"),
            "Authorization: Bearer ".to_owned(),
            "https://a:b@".to_owned(),
        ] {
            let time = |bytes: usize| {
                let text = unit.repeat(bytes / unit.len());
                let begun = Instant::now();
                std::hint::black_box(redact(&text));
                begun.elapsed()
            };
            // Four times the text; a quadratic pattern takes 16 times as long. A busy
            // host slows a run and never speeds one up, so the fastest of each
            // decide: of five, and of more for a while when five say it is slow.
            let begun = Instant::now();
            let (mut short, mut long) = (Duration::MAX, Duration::MAX);
            for run in 0.. {
                let late = begun.elapsed() > Duration::from_secs(5);
                if run >= 5 && (late || long < short * 9) {
                    break;
                }
                short = short.min(time(256 << 10));
                long = long.min(time(1 << 20));
            }
            assert!(long < short * 9, "{unit}: {short:?}, then {long:?}");
        }
    }

    /// A JSON Web Token goes as a whole, whatever its letters spell.
    #[test]
    fn test_redacts_a_json_web_token_that_holds_another_shape() {
        let inner = format!("ghp_{}", "a".repeat(36));
        for jwt in [
            format!("eyJ{inner}.{inner}.{inner}"),
            format!("eyJhbGciOiJIUzI1NiJ9.eyJz{inner}.dBjftJeZ4CVP"),
        ] {
            assert_eq!(redact(&format!("jwt={jwt};")), "jwt=[REDACTED];");
        }
        assert_eq!(redact(&format!("eyJ{inner}")), "eyJ[REDACTED]");
    }

    #[test]
    fn test_redacts_across_an_escaped_gap() {
        for gap in [r"\n", r"\t", r"\r\n", r" \\n ", "%20", "\n"] {
            assert_eq!(
                redact(&format!("Bearer{gap}0123456789abcdef0123")),
                format!("Bearer{gap}[REDACTED]")
            );
            assert_eq!(
                redact(&format!("Authorization:{gap}Basic{gap}dXNlcjpodW50ZXIy")),
                format!("Authorization:{gap}Basic{gap}[REDACTED]")
            );
        }
    }

    /// PHP and others escape the slashes of a URL in JSON.
    #[test]
    fn test_redacts_a_userinfo_behind_escaped_slashes() {
        for slashes in [r"\/\/", r"\\/\\/"] {
            assert_eq!(
                redact(&format!(
                    r#"{{"url":"https:{slashes}alice:hunter2@h.com"}}"#
                )),
                format!(r#"{{"url":"https:{slashes}[REDACTED]@h.com"}}"#)
            );
            let user = format!("ssh:{slashes}git@h.com");
            assert_eq!(redact(&user), user);
        }
    }

    /// `NAME_token` has no word boundary before the token.
    #[test]
    fn test_redacts_a_token_glued_to_a_name_by_an_underscore() {
        let tokens = [
            format!("sk-proj-{}", "dE4_-".repeat(8)),
            format!("sk-svcacct-{}", "dE4_-".repeat(8)),
            format!("sk-{}", "e".repeat(48)),
            format!("sk-or-v1-{}", "0a1b".repeat(16)),
            "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789".to_owned(),
            concat!("AKIA", "IOSFODNN7EXAMPLE").to_owned(),
            concat!("ASIA", "IOSFODNN7EXAMPLE").to_owned(),
            format!("ya29.{}", "a0Af_-".repeat(10)),
            format!("xoxb-{}", "123456789012-".repeat(3)),
            format!("xapp-1-{}", "A0123456789-".repeat(3)),
            format!("hf_{}", "aB".repeat(17)),
            format!("ghp_{}", "a".repeat(36)),
            format!("github_pat_{}", "B1_".repeat(25)),
            format!("glpat-{}", "c".repeat(20)),
            format!("AIza{}", "Sy-_9".repeat(7)),
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r"
                .to_owned(),
            format!("npm_{}", "a1B2".repeat(9)),
            format!("pypi-AgE{}", "Ic-_".repeat(20)),
        ];
        for name in ["OPENAI_", "KEY__", "_"] {
            for token in &tokens {
                assert_eq!(
                    redact(&format!("set {name}{token} now")),
                    format!("set {name}[REDACTED] now")
                );
            }
        }
        // Names that hold a prefix after an underscore.
        for clean in [
            "messages_sk-translations-for-the-settings-page.json",
            "swarm/fix_sk-abcdefghij-klmnopqrst-uvwxyz0123",
            "card_xoxo-hugs-and-kisses-to-you",
            concat!("BUILD_AKIA", "IOSFODNN7EXAMPLES"),
            "shelf_hf_model_weights_and_their_checksums_v2",
        ] {
            assert_eq!(redact(clean), clean);
        }
    }

    #[test]
    fn test_sk_prefix_needs_a_word_boundary() {
        let input = "branch swarm/task-abcdefghijklmnopqrstuvwxyz0123 pushed";
        assert_eq!(redact(input), input);
    }

    #[test]
    fn test_redact_is_noop_on_clean_text() {
        let input = "On branch main\nnothing to commit, working tree clean\n";
        assert_eq!(redact(input), input);
    }

    #[test]
    fn test_truncate_noop_under_budget() {
        let input = "short and sweet";
        assert_eq!(truncate(input, MAX_OUTPUT_BYTES), input);
    }

    #[test]
    fn test_truncate_keeps_head_and_tail_and_marks_the_cut() {
        let input = format!(
            "HEAD-LINE\n{}\nfatal: the line that explains it",
            "x".repeat(MAX_OUTPUT_BYTES * 2)
        );
        let out = truncate(&input, MAX_OUTPUT_BYTES);
        assert!(out.len() < input.len());
        assert!(out.starts_with("HEAD-LINE"));
        assert!(out.ends_with("fatal: the line that explains it"));
        assert!(out.contains("[truncated "));
        let dropped = input.len() - MAX_OUTPUT_BYTES;
        assert!(
            out.contains(&format!("[truncated {dropped} bytes]")),
            "{out}"
        );
    }

    #[test]
    fn test_truncate_never_splits_a_multibyte_char() {
        // Every char is 3 bytes; an odd budget lands mid-character on
        // both sides of the cut if truncation were byte-naive (which
        // would panic on the slice).
        let input = "€".repeat(4000);
        let out = truncate(&input, 11);
        assert!(out.starts_with('€'));
        assert!(out.ends_with('€'));
    }

    #[test]
    fn test_sanitize_redacts_before_truncating_so_a_split_token_cant_leak() {
        // A secret straddling the head cut: truncating first would keep
        // an unmatchable half of it.
        let key = format!("sk-ant-{}", "b".repeat(40));
        let padding = "x".repeat(MAX_OUTPUT_BYTES / 2 - 10);
        let input = format!("{padding}{key}{}", "y".repeat(MAX_OUTPUT_BYTES));
        let out = sanitize(&input);
        assert!(!out.contains(&key));
        assert!(!out.contains("sk-ant-"));
    }

    #[test]
    fn test_sanitize_handles_realistic_push_rejection_stderr() {
        let input = "To https://ghp_1234567890abcdefghijklmnopqrstuv@github.com/org/repo.git\n \
                      ! [rejected]        swarm/agent-abcd1234 -> swarm/agent-abcd1234 (fetch first)\n";
        let out = sanitize(input);
        assert!(!out.contains("ghp_1234567890abcdefghijklmnopqrstuv"));
        assert!(out.contains("rejected"));
    }
}
