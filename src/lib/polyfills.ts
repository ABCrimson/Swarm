// ── Runtime Polyfills ───────────────────────────────
// Engine gaps the app's code assumes are filled, closed by `src/boot.ts`
// before the first app module evaluates. A large one loads only where it is
// missing, so an engine with a native `Temporal` (Chromium 144, Safari 27.3,
// WebKitGTK 2.54 or newer) never fetches a byte of it.

import { makeId } from "#lib/new-id";

/**
 * Installs the `temporal-polyfill` implementation (ISO 8601 + Gregorian
 * calendars) as the global `Temporal` when the engine has none: Safari and
 * WKWebView before 27.3, WebKitGTK before 2.54 and WebView2 before 144, all
 * within the supported floors (WebKit 18.4, Chromium 136).
 * The app calls it unguarded (timestamps, the days of sessions, the palette's frecency,
 * workflow names), so without this those paths throw. Like the polyfill's
 * `global` entry, it also installs the Temporal-aware `Intl.DateTimeFormat` and
 * `Date.prototype.toTemporalInstant`.
 */
export async function ensureTemporal(): Promise<void> {
  if ("Temporal" in globalThis) return;
  const { installImplementation } = await import("temporal-polyfill/shim");
  installImplementation();
}

/**
 * Gives the page `crypto.randomUUID` where it is no secure context, as over plain http from another machine
 * (`swarmd --serve-ui`): the browsers leave it out there, and the app calls it unguarded.
 */
export function ensureRandomUUID(): void {
  if (!("randomUUID" in crypto)) Object.assign(crypto, { randomUUID: makeId });
}
