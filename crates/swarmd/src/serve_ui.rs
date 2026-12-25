//! `--serve-ui DIR`: serves the browser build of the frontend from a
//! directory on disk. `pnpm build:web` produces it (in `dist-web/`) with the
//! Vite define `__SWARM_TRANSPORT__` set to `"ws"`, so the bundle talks to
//! the daemon that served it over `/ws` instead of Tauri IPC.
//!
//! - `/assets/*` holds Vite's content-hashed files. They are cached for a
//!   year (`immutable`). A missing one is a plain 404 with
//!   `Cache-Control: no-store` (the file may be about to land, mid
//!   `pnpm build:web`), never `index.html` (which a browser would reject as
//!   a script with the wrong MIME type).
//! - Any other path serves the file under `DIR` with `Cache-Control:
//!   no-cache`, so an upgraded bundle is picked up on the next load. A
//!   missing path whose last segment has an extension (`/favicon.ico`,
//!   which browsers request on their own) is a 404 with `Cache-Control:
//!   no-store`, never `index.html`: only a path without one, a client-side
//!   route, falls back to `index.html` (see `only_routes`).
//! - A path with a hidden segment (`.git`, `.env`, ...), with an encoded
//!   separator (`%2f`, `%5c`) that would smuggle one past that check, or with
//!   a `~` or `:` (an 8.3 short name or an NTFS stream on Windows), is a 404.
//! - A body is compressed on the fly with the coding tower-http's negotiation
//!   picks: of zstd and gzip, the one `Accept-Encoding` gives the highest
//!   q-value, a `*` entry counting for every coding it does not name. A
//!   request with no `Accept-Encoding`, or that ranks identity above both
//!   (a coding this build lacks, such as `br`, counts as unlisted), gets
//!   the body as it is; one
//!   that refuses identity (`identity;q=0`, `*;q=0`) and accepts neither
//!   coding gets a 406 with the plain body. The default predicate skips
//!   bodies under 32 bytes, images other than SVG and event streams. The
//!   layer sits inside the security headers, which stay on every response.
//! - Every `ETag` is weak (see `weaken_etag`): one file's codings share it,
//!   and `If-None-Match` revalidation still gets a 304.
//! - Every response carries [`CSP`] and the other headers in
//!   [`SECURITY_HEADERS`].
//!
//! The router-wide `Host`/`Origin` allow-list (see `crate::auth`) runs
//! before any of this, exactly as for `/ws`.
//!
//! The bundle is not embedded in the binary. Embedding it would mean a
//! `tower_http::services::fs::Backend` over compiled-in assets, served
//! through `ServeDir::with_backend`.

use std::io;
use std::path::Path;

use axum::Router;
use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue, Response, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::IntoResponse;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeader;
use tower_http::set_header::response::SetMultipleResponseHeadersLayer;

use crate::AppState;

/// The Content Security Policy of every served response.
///
/// - Scripts load only from this origin: no inline script and no `eval`
///   (`src/boot.ts` sets zod's `jitless`, so zod never tries
///   `new Function`). Workers may also be `blob:` URLs, as in the desktop
///   policy.
/// - Stylesheets load from this origin. `<style>` elements may be inline
///   (`style-src-elem`), because libraries inject them at runtime: sonner
///   its toast styles, xterm.js its scrollbar colours (and, under its DOM
///   renderer, the theme and cell dimensions). Style attributes stay
///   restricted. Without this, toasts render unstyled and the terminal
///   loses its themed scrollbar.
/// - Images may also be `data:` URIs, because Vite inlines small assets. Fonts
///   load from this origin only: `vite.config.ts` never inlines one.
/// - `connect-src 'self'` covers the page's own `ws:`/`wss:` connection back
///   to this daemon, and nothing else: no other host, and no
///   `api.anthropic.com` (the browser build has no webview-direct AI chat;
///   agents run daemon-side).
/// - `frame-ancestors 'none'`: the authenticated UI can never be framed by
///   another page (clickjacking).
/// - `object-src`, `base-uri` and `form-action` are locked down as well.
pub const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; \
style-src-elem 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; \
connect-src 'self'; worker-src 'self' blob:; \
object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/// Security headers on every served response, [`CSP`] included.
pub const SECURITY_HEADERS: [(HeaderName, &str); 5] = [
    (header::CONTENT_SECURITY_POLICY, CSP),
    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    (header::REFERRER_POLICY, "no-referrer"),
    (
        HeaderName::from_static("cross-origin-opener-policy"),
        "same-origin",
    ),
    (
        HeaderName::from_static("cross-origin-resource-policy"),
        "same-origin",
    ),
];

const IMMUTABLE: HeaderValue = HeaderValue::from_static("public, max-age=31536000, immutable");
const NO_CACHE: HeaderValue = HeaderValue::from_static("no-cache");
const NO_STORE: HeaderValue = HeaderValue::from_static("no-store");

/// Checks that `dir` holds a web bundle (an `index.html`), so a mistyped
/// path fails at startup instead of serving 404s, or serving the wrong
/// directory.
///
/// # Errors
///
/// `dir/index.html` is missing or unreadable.
pub fn check_bundle(dir: &Path) -> io::Result<()> {
    let index = dir.join("index.html");
    if std::fs::metadata(&index)?.is_file() {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} Is Not A File", index.display()),
        ))
    }
}

/// The static-file router for `dir` (see the module doc).
pub fn router(dir: &Path) -> Router<AppState> {
    let assets = SetResponseHeader::overriding(
        ServeDir::new(dir.join("assets")),
        header::CACHE_CONTROL,
        asset_cache_control,
    );
    let index = Router::new()
        .fallback_service(ServeFile::new(dir.join("index.html")))
        .layer(middleware::from_fn(only_routes));
    let pages = SetResponseHeader::overriding(
        ServeDir::new(dir).fallback(index),
        header::CACHE_CONTROL,
        page_cache_control,
    );
    let headers = SECURITY_HEADERS
        .into_iter()
        .map(|(name, value)| (name, HeaderValue::from_static(value)).into())
        .collect();

    Router::new()
        .nest_service("/assets", assets)
        .fallback_service(pages)
        .layer(CompressionLayer::new())
        .layer(middleware::map_response(weaken_etag))
        .layer(middleware::from_fn(deny_hidden))
        .layer(SetMultipleResponseHeadersLayer::<Response<Body>>::overriding(headers))
}

/// `immutable` for a served asset (or a `304` revalidating one), and
/// `no-store` for an error, so a 404 is never cached for a year.
fn asset_cache_control<B>(response: &Response<B>) -> Option<HeaderValue> {
    let status = response.status();
    Some(
        if status.is_success() || status == StatusCode::NOT_MODIFIED {
            IMMUTABLE
        } else {
            NO_STORE
        },
    )
}

/// `no-cache` for a served page or file (or a `304`), and `no-store` for
/// any other status, so a missing file's 404 is never stored.
fn page_cache_control<B>(response: &Response<B>) -> Option<HeaderValue> {
    let status = response.status();
    Some(
        if status.is_success() || status == StatusCode::NOT_MODIFIED {
            NO_CACHE
        } else {
            NO_STORE
        },
    )
}

/// Guards the `index.html` fallback, which runs only for a path with no
/// file under `DIR`: a last segment with an extension names a file, so it
/// gets a 404 instead of the app's HTML (a 200 `text/html` body for an
/// icon or a script is wrong, and a browser would keep it); any other path
/// is a client-side route and gets `index.html`. The path is still
/// percent-encoded here and `ServeDir` decodes it, so `%2e` counts as a
/// dot, as in [`deny_hidden`].
async fn only_routes(request: Request, next: Next) -> Response<Body> {
    let names_a_file = request
        .uri()
        .path()
        .rsplit('/')
        .next()
        .is_some_and(|segment| {
            segment.contains('.') || segment.to_ascii_lowercase().contains("%2e")
        });
    if names_a_file {
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(request).await
}

/// Marks `ServeDir`'s `ETag` weak. It derives a strong tag from the file's
/// mtime and size, and the compression layer leaves it as it is, so the
/// zstd, gzip and identity bodies of one file would share one strong
/// validator, which RFC 9110 §8.8.3 forbids. Every response, a `304`
/// included, carries the weak tag, so a revalidated cache entry keeps the
/// tag it was stored with; `If-None-Match` compares weakly, so the `304`
/// still comes, and a client never puts a weak tag in `If-Range`.
async fn weaken_etag(mut response: Response<Body>) -> Response<Body> {
    let weak = response
        .headers()
        .get(header::ETAG)
        .filter(|tag| !tag.as_bytes().starts_with(b"W/"))
        .and_then(|tag| HeaderValue::from_bytes(&[b"W/", tag.as_bytes()].concat()).ok());
    if let Some(weak) = weak {
        response.headers_mut().insert(header::ETAG, weak);
    }
    response
}

/// 404s any path with a hidden segment, percent-encoded or not, and any
/// path with an encoded separator (`%2f`, or `%5c`, which Windows splits
/// on): `ServeDir` decodes it into a real one, so `/assets%2f.env` would
/// otherwise reach `assets/.env` without any segment here starting with a dot.
/// Also 404s any `~` or `:`, raw or encoded, because Windows resolves an 8.3
/// short name (`/GIT~1/config`) or an NTFS stream (`/index.html:x`) without a
/// dot-led segment.
async fn deny_hidden(request: Request, next: Next) -> Response<Body> {
    let path = request.uri().path().to_ascii_lowercase();
    let hidden = path.contains("%2f")
        || path.contains("%5c")
        || path.contains('\\')
        || path.contains('~')
        || path.contains("%7e")
        || path.contains(':')
        || path.contains("%3a")
        || path
            .split('/')
            .any(|segment| segment.starts_with('.') || segment.starts_with("%2e"));
    if hidden {
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(request).await
}
