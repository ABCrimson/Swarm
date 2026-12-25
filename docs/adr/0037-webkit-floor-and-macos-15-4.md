# ADR-0037: The webview floor is WebKit 18.4, so macOS 15.4

- **Status:** Accepted
- **Date:** 2026-10-10

## Context

The frontend builds for `esnext` with no syntax downleveling and calls recent platform APIs without
guards: iterator helpers, `Error.isError`, `RegExp.escape`, `JSON.rawJSON`. WebView2 on Windows is
Chromium, and 136 or newer carries all four. `bundle.windows.minimumWebview2Version` makes both Windows
installers update an older WebView2 to it. The NSIS installer skips the update when the registry has
no EdgeUpdate path; when an update fails it asks Abort, Retry or Ignore, and only Ignore installs
over the old runtime, so the NSIS path has no hard floor. The MSI runs the update as a checked
custom action (`Return="check"`), so a failed update fails the MSI install. WebKitGTK follows the
Linux distribution, and WKWebView on macOS is the system WebKit, updated with the OS or a
standalone Safari update. Safari 18.4 is the first WebKit with all four.
[ADR-0031](0031-temporal-polyfill-boot-entry.md) covers the one gap that is polyfilled, `Temporal`.

## Decision

The supported webview is WebKit 18.4 or Chromium 136 class or newer. `bundle.macOS.minimumSystemVersion` in
`tauri.conf.json` is `15.4`, the oldest macOS that ships it with the OS (Safari 18.4 also installs on
macOS 13 and 14, but `Info.plist` can only require an OS version). `vite.config.ts` records the same
floor.

Playwright's `webkit`, `web-webkit` and `firefox` projects are `default: false`; CI's e2e job
selects `chromium`, `web`, `webkit` and `web-webkit`, so CI runs the suite in WebKit too (one
arrow-key focus-ring test is `fixme` there, `e2e/settings.spec.ts`), with `--shuffle` so no spec
depends on order; Firefox runs on request.

## Consequences

- macOS 13 and 14 users cannot install the app, even with a current standalone Safari.
- A new use of a recent API is checked against WebKit before it ships; the polyfill-or-avoid list
  grows only by decision.
- Playwright's WebKit is not WKWebView, so the WebKit projects narrow the gap but does not close it.
