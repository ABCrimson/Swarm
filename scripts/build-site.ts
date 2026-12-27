// Builds the GitHub Pages docs site into dist-site/.
//
// docs/*.md is the only content source (subdirectories such as docs/adr
// and docs/history are not published; links into them point
// at GitHub). Each page is rendered with marked into
// the site/_template.html shell and written to dist-site/<name>.html, so the
// published URLs (./architecture.html, ./api.html, ...) stay stable. Each page
// gets a contents list built from its h2/h3 headings, a permalink per h2/h3,
// previous/next links in the nav's order and an edit link.
// site/index.html is copied with the latest release (package.json's version,
// dated from its CHANGELOG.md heading) and the head metadata of metaTags
// filled in, alongside the shared assets.
// dist-site/404.html is the template shell, listed in no nav and without the
// footer that holds the pager and the edit link, marked noindex, with every
// local href and src rewritten to root-absolute
// /Swarm/ (a regex in notFound, not SITE_URL), because GitHub Pages serves it
// for a miss at any depth.
//
// The build fails rather than publish a page that drifted: a placeholder that
// is missing or repeated, a nav that does not list every page, a landing-page
// nav that differs from the template's, a link from a doc to a heading anchor
// or from the landing page to an anchor that does not exist, a relative doc
// link or a `blob/main/` link to a file that does not exist in the repo, a doc
// link to a `javascript:` URL, a heading that takes an id the page shell owns,
// a LEGACY_IDS entry whose heading is gone, unrendered emphasis, a
// landing-page doc card whose title is not its page's H1, a version in the
// landing page's claims section that CHANGELOG.md does not release on that date,
// a CHANGELOG.md with no [Unreleased] section, a "proposed next version" that
// is repeated, not newer than the release or already released, a missing
// asset, an element, url(), image-set() or @import that would load from an
// absolute or protocol-relative URL (see checkNoExternalResources, a
// best-effort drift scan; the page's Content-Security-Policy is what blocks a
// cross-origin load), a page whose Content-Security-Policy tag is missing,
// repeated, not right after the charset or preceded by anything but the
// doctype, <html>, <head> and the charset, hand-written markup the policy
// refuses (see checkInlineCsp), or site script that opens a connection (see
// checkNoExternalScript).
//
// Run with `pnpm build:site` (Node runs this erasable TypeScript natively).

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, posix } from "node:path";
import { Marked, type Token, type Tokens } from "marked";

const root = join(import.meta.dirname, "..");
const docsDir = join(root, "docs");
const siteDir = join(root, "site");
const outDir = join(root, "dist-site");
const REPO = "https://github.com/ABCrimson/Swarm";
const BLOB = `${REPO}/blob/main/`;
const EDIT = `${REPO}/edit/main/`;

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };

// Every placeholder must be present exactly once, or the build fails.
const TITLE = "PAGE_TITLE";
const DESCRIPTION = "PAGE_DESCRIPTION";
const EDIT_URL = "EDIT_URL";
const CONTENT = "<!-- CONTENT -->";
const TOC = "<!-- TOC -->";
const PAGER = "<!-- PAGER -->";
const LATEST_RELEASE = "<!-- LATEST_RELEASE -->";

/** Copied into dist-site/ beside the pages; each must exist. */
const ASSETS = [
  "favicon.ico",
  "favicon.svg",
  "mark.svg",
  "apple-touch-icon.png",
  "og.png",
  ".nojekyll",
  "site.css",
  "site.js",
] as const;

/** Where the site is served; the one place a page names its own origin. */
const SITE_URL = "https://abcrimson.github.io/Swarm/";
const META = "<!-- META -->";

/**
 * The per-page head metadata that repeats the title and description: canonical
 * and Open Graph URLs, the social card, the tint of the browser chrome (the
 * `--bg` branches in site.css) and the iOS icon. `url` is null for the 404
 * page, which names no canonical address of its own. Both values arrive
 * escaped. site/index.html gets the same tags through its own META
 * placeholder, from its `<meta name="description">`.
 */
function metaTags(title: string, description: string, url: string | null): string {
  return [
    ...(url === null
      ? ['<meta name="robots" content="noindex">']
      : [`<link rel="canonical" href="${url}">`]),
    '<meta property="og:type" content="website">',
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    ...(url === null ? [] : [`<meta property="og:url" content="${url}">`]),
    `<meta property="og:image" content="${SITE_URL}og.png">`,
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="theme-color" media="(prefers-color-scheme: light)" content="oklch(0.975 0.007 266)">',
    '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="oklch(0.165 0.028 266)">',
    '<link rel="apple-touch-icon" href="./apple-touch-icon.png">',
  ].join("\n");
}

/** Code-fence languages shown to assistive technology, in Title Case. */
const CODE_LANGUAGES = new Map([
  ["bash", "Shell"],
  ["sh", "Shell"],
  ["shell", "Shell"],
  ["css", "CSS"],
  ["json", "JSON"],
  ["powershell", "PowerShell"],
  ["toml", "TOML"],
  ["ts", "TypeScript"],
  ["typescript", "TypeScript"],
  ["yaml", "YAML"],
  ["yml", "YAML"],
]);

/**
 * Ids the hand-maintained site (replaced by this build in 3041e34) gave to
 * headings that still exist, keyed by page and then by the heading's GitHub
 * slug. Each is emitted as a hidden alias so an old deep link such as
 * `performance.html#react-19-compiler` still lands on its heading.
 */
const LEGACY_IDS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  [
    "contributing",
    new Map([
      ["typescript--react", "typescript-react"],
      ["why-zustand--jotai", "why-zustand-jotai"],
    ]),
  ],
  ["performance", new Map([["react-19--compiler", "react-19-compiler"]])],
]);

const read = (path: string): string => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const stripTags = (html: string): string => html.replace(/<[^>]*>/g, "");

/** Percent-decodes a URL component, or returns undefined when it is malformed. */
function tryDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/**
 * The repo path a link's path names: its query dropped and its percent-escapes
 * decoded (left as written when they are malformed), so `SECURITY%2Emd` and
 * `SECURITY.md?plain=1` both name SECURITY.md.
 */
function onDiskPath(path: string): string {
  const bare = path.split("?", 1)[0] ?? "";
  return tryDecode(bare) ?? bare;
}

const ALERT_LABELS = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
} as const;
type AlertKind = keyof typeof ALERT_LABELS;

/** A GitHub alert marker: the first line of a blockquote's first paragraph. */
const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/;

/**
 * If a blockquote opens with an alert marker (`> [!WARNING]`), removes the
 * marker from its tokens and returns the kind. It reads lexed tokens, not the
 * source text, so the same characters in a code block stay literal.
 */
function takeAlert(quote: Tokens.Blockquote): AlertKind | undefined {
  const [para] = quote.tokens;
  if (para?.type !== "paragraph") return undefined;
  const inline = (para as Tokens.Paragraph).tokens;
  const first = inline[0];
  if (first?.type !== "text") return undefined;
  const text = first as Tokens.Text;
  const marker = ALERT_MARKER.exec(text.raw);
  if (!marker) return undefined;
  text.raw = text.raw.slice(marker[0].length);
  text.text = text.text.slice(marker[0].length);
  if (text.raw === "") inline.shift();
  if (inline.length === 0) quote.tokens.shift();
  return (marker[1] ?? "").toLowerCase() as AlertKind;
}

/** GitHub's heading-anchor algorithm, so `file.md#anchor` links keep working. */
function createSlugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text) => {
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replaceAll(" ", "-");
    let slug = base;
    while (seen.has(slug)) {
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      slug = `${base}-${n}`;
    }
    seen.set(slug, 0);
    return slug;
  };
}

/**
 * Fails if `*` / `**` emphasis markers survive as literal text outside code,
 * so any parse slip that leaves emphasis unrendered is a build error.
 * Intentionally literal asterisks belong in a code span.
 */
function checkEmphasis(html: string, file: string): void {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(pre|code)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]*>/g, "");
  const leftover =
    /\*\*(?=\S)[^*]{0,200}?\S\*\*|(?<![\w*\\])\*(?=[^\s*])[^*]{0,200}?[^\s*\\]\*(?![\w*])/.exec(
      text,
    );
  if (leftover) {
    throw new Error(`${file}: unrendered emphasis in output: ${JSON.stringify(leftover[0])}`);
  }
}

function fillOnce(html: string, placeholder: string, value: string, file: string): string {
  const parts = html.split(placeholder);
  if (parts.length !== 2) {
    throw new Error(`${file}: expected exactly one ${placeholder}, found ${parts.length - 1}`);
  }
  return parts.join(value);
}

const NAV = /<nav class="nav"[\s\S]*?<\/nav>/;

/**
 * Fails unless the page's `<nav class="nav">` links every docs page once, and
 * no other `./*.html` but the index. Returns the pages in nav order, which is
 * also the previous/next reading order.
 */
function checkNav(html: string, pages: readonly string[], file: string): string[] {
  const nav = html.match(NAV)?.[0] ?? "";
  const order = [...nav.matchAll(/href="\.\/([\w-]+)\.html"/g)].map((m) => m[1] as string);
  const linked = new Set(order);
  const missing = pages.filter((page) => !linked.has(page));
  const stale = [...linked].filter((page) => page !== "index" && !pages.includes(page));
  if (missing.length > 0 || stale.length > 0 || linked.size !== order.length) {
    throw new Error(
      `${file}: nav is out of sync with docs/*.md (missing: ${missing.join(", ") || "none"}; ` +
        `no such page: ${stale.join(", ") || "none"}; each page once: ${linked.size === order.length})`,
    );
  }
  return order.filter((page) => page !== "index");
}

/** Marks the current page's nav link; fails unless exactly one link matches. */
function markCurrent(html: string, name: string, file: string): string {
  const nav = html.match(NAV)?.[0] ?? "";
  const plain = `<a href="./${name}.html">`;
  const marked = fillOnce(nav, plain, `<a href="./${name}.html" aria-current="page">`, file);
  return html.replace(nav, () => marked);
}

/**
 * The policy tag every page carries right after the charset: the browser, not
 * the scans below, refuses any load from another origin. A meta policy governs
 * only what the parser meets after it, so nothing may come before it but the
 * doctype, `<html>`, `<head>` and the charset. A tag written above `<head>`
 * still loads first: the parser opens an implicit head for it.
 */
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'inline-speculation-rules'; base-uri 'none'; form-action 'none'; object-src 'none'">`;
const HEAD_START = `<head>\n<meta charset="utf-8">\n${CSP}\n`;

/**
 * Fails unless the page has the policy exactly once, right after the charset
 * that opens its head, with nothing but the doctype and `<html>` before it.
 */
function checkCsp(html: string, file: string): void {
  const at = html.indexOf(HEAD_START);
  if (
    html.split(CSP).length !== 2 ||
    at === -1 ||
    !/^<!doctype html>\s*<html\b[^>]*>\s*$/i.test(html.slice(0, at))
  ) {
    throw new Error(
      `${file}: the Content-Security-Policy tag must appear once, on the line right after <head> and <meta charset="utf-8">`,
    );
  }
}

/**
 * Markup the policy refuses without a trace: a `<style>` element, a `style=`
 * or `on*=` attribute, a `javascript:` URL in href, src, action, formaction
 * or xlink:href, and any inline classic, module or
 * import-map script (speculation rules and JSON data blocks excepted; style
 * falls back to default-src 'self'; script-src has no 'unsafe-inline'). A
 * Markdown link to a `javascript:` URL is refused in rewriteHref instead.
 * Run only over markup a person wrote: the hand-written
 * shells and the raw HTML in docs, never rendered prose, where a heading such
 * as "The onload= Handler" ends up inside an attribute value.
 */
function checkInlineCsp(html: string, file: string): void {
  const bad =
    /<style\b/i.exec(html) ??
    /<[a-z][^>]*\s(?:style|on[a-z]+)\s*=/i.exec(html) ??
    /<script\b(?![^>]*\b(?:src\s*=|type\s*=\s*["']?(?:speculationrules|application\/(?:ld\+)?json)\b))/i.exec(
      html,
    ) ??
    /<[a-z][^>]*\s(?:href|src|action|formaction|xlink:href)\s*=\s*["']?\s*javascript:/i.exec(html);
  if (bad) throw new Error(`${file}: markup the Content-Security-Policy refuses: ${bad[0]}`);
}

/** An absolute URL with any scheme (`https://`, `ftp://`) or a protocol-relative one (`//`). */
const ABSOLUTE = String.raw`(?:[a-z][a-z\d+.-]*:)?\/\/`;

/** The elements that fetch what an attribute names, and those attributes. */
const LOADING_TAG =
  /<(?:script|img|iframe|source|track|video|audio|embed|object|link|image|use)\b[^>]*>/gi;
const LOADING_ATTR =
  /\s(?:src|href|xlink:href|data|srcset|imagesrcset|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;

/**
 * A best-effort drift scan; the page's Content-Security-Policy is what blocks
 * a cross-origin load. Fails if HTML or CSS would fetch from another origin. In HTML: a script,
 * img, iframe, source, track, video, audio, embed, object, link, image or use
 * element whose src, href, xlink:href, data, srcset, imagesrcset or poster
 * (double-quoted, single-quoted or unquoted; each srcset candidate) is an
 * absolute or protocol-relative URL. In HTML and CSS: a url(), image-set() or
 * @import naming one. `<a href>` is a link, not a load, and is not checked,
 * nor is `<link rel="canonical">`.
 */
function checkNoExternalResources(text: string, file: string): void {
  const absolute = new RegExp(`^\\s*${ABSOLUTE}`, "i");
  for (const [tag] of text.matchAll(LOADING_TAG)) {
    // A canonical link names the page's own address; it fetches nothing.
    // Only a rel that is exactly `canonical`: `rel="canonical preload"` loads.
    if (/\brel\s*=\s*(["']?)canonical\1(?=[\s/>])/i.test(tag)) continue;
    for (const [, dq, sq, bare] of tag.matchAll(LOADING_ATTR)) {
      const urls = (dq ?? sq ?? bare ?? "").split(",").map((candidate) => candidate.trim());
      if (urls.some((url) => absolute.test(url))) {
        throw new Error(`${file}: loads a resource from another origin: ${tag}`);
      }
    }
  }
  const css = new RegExp(
    `url\\(\\s*['"]?\\s*${ABSOLUTE}|image-set\\([^)]*['"]\\s*${ABSOLUTE}|@import\\s+(?:url\\()?\\s*['"]?\\s*${ABSOLUTE}`,
    "i",
  ).exec(text);
  if (css) throw new Error(`${file}: loads a resource from another origin: ${css[0]}`);
}

/**
 * A best-effort drift scan; the page's Content-Security-Policy is what blocks
 * a cross-origin load. Fails if script names another origin: fetch(),
 * import(), importScripts() or sendBeacon() given an absolute or
 * protocol-relative URL literal, a static `import … from` one, or any
 * `new WebSocket`, `EventSource`, `Worker` or `SharedWorker`.
 */
function checkNoExternalScript(text: string, file: string): void {
  const hit =
    new RegExp(
      `\\b(?:fetch|import|importScripts|sendBeacon)\\s*\\(\\s*[\`'"]\\s*${ABSOLUTE}|\\bimport\\b[^;]*?\\bfrom\\s*['"]\\s*${ABSOLUTE}|\\bimport\\s*['"]\\s*${ABSOLUTE}`,
      "i",
    ).exec(text) ?? /\bnew\s+(?:WebSocket|EventSource|Worker|SharedWorker)\s*\(/.exec(text);
  if (hit) throw new Error(`${file}: opens a connection from script: ${hit[0]}`);
}

/** The bodies of the inline `<script>` elements in a hand-written page. */
const inlineScripts = (html: string): string[] =>
  [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? "");

/** The first sentence of a paragraph, as plain text, cut to a search-snippet length. */
function metaDescription(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const sentence = flat.split(/(?<=[.!?])\s/, 1)[0] ?? flat;
  if (sentence.length <= 200) return sentence;
  return `${sentence.slice(0, sentence.lastIndexOf(" ", 199))}…`;
}

/** A SemVer 2.0.0 version: x.y.z, an optional `-pre.release` and optional `+build` metadata. */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

/**
 * Orders two versions by SemVer 2.0.0 precedence, returning -1, 0 or 1: x, y
 * and z numerically; then a pre-release (`x.y.z-rc.1`) before its plain
 * x.y.z; then the pre-release identifiers left to right, a numeric one
 * numerically and before any alphanumeric one, alphanumeric ones in ASCII
 * order, and a shorter run of equal identifiers first. Build metadata is
 * ignored. Fails on a string that is not a version.
 */
function compareVersions(a: string, b: string): number {
  const parse = (version: string): [number[], string[]] => {
    const match = SEMVER.exec(version);
    if (!match) throw new Error(`not a SemVer 2.0.0 version: ${JSON.stringify(version)}`);
    const [, x = "", y = "", z = "", pre] = match;
    return [[Number(x), Number(y), Number(z)], pre === undefined ? [] : pre.split(".")];
  };
  const [aCore, aPre] = parse(a);
  const [bCore, bPre] = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (aCore[i] ?? 0) - (bCore[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  // Without a pre-release a version ranks above any of its pre-releases.
  if (aPre.length === 0 || bPre.length === 0) return Math.sign(bPre.length - aPre.length);
  for (let i = 0; i < Math.min(aPre.length, bPre.length); i++) {
    const p = aPre[i] ?? "";
    const q = bPre[i] ?? "";
    if (p === q) continue;
    const pNumeric = /^\d+$/.test(p);
    const qNumeric = /^\d+$/.test(q);
    if (pNumeric && qNumeric) return Math.sign(Number(p) - Number(q));
    if (pNumeric !== qNumeric) return pNumeric ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return Math.sign(aPre.length - bPre.length);
}

// Self-check, on every build: each version ranks strictly below every later
// one (the SemVer 2.0.0 §11 example plus a release line), and build metadata
// changes nothing.
const VERSION_ORDER = [
  "0.9.0",
  "0.10.0",
  "1.0.0-alpha",
  "1.0.0-alpha.1",
  "1.0.0-alpha.beta",
  "1.0.0-beta",
  "1.0.0-beta.2",
  "1.0.0-beta.11",
  "1.0.0-rc.1",
  "1.0.0",
  "1.0.1-rc.1",
  "1.0.1",
];
for (const [i, lower] of VERSION_ORDER.entries()) {
  for (const higher of VERSION_ORDER.slice(i + 1)) {
    if (compareVersions(lower, higher) !== -1 || compareVersions(higher, lower) !== 1) {
      throw new Error(`compareVersions: ${lower} must rank below ${higher}`);
    }
  }
  if (compareVersions(lower, `${lower}+build.7`) !== 0) {
    throw new Error(`compareVersions: ${lower} and ${lower}+build.7 must rank equal`);
  }
}

interface Heading {
  depth: 2 | 3;
  id: string;
  html: string;
}

interface RenderedPage {
  /** The H1 as plain text, for `<title>` and the doc-card check. */
  title: string;
  description: string;
  /** The hero (H1 and lead paragraph) plus the page body. */
  content: string;
  headings: Heading[];
  ids: Set<string>;
  /** Links to headings: [target page, anchor] pairs to validate once every page is rendered. */
  anchors: Array<[string, string]>;
}

/**
 * Renders docs/<name>.md. `shellIds` are the ids site/_template.html already
 * uses (`content`, `copy-status`); a heading or legacy alias that takes one
 * fails the build, since two elements would then share an id and whichever
 * comes first wins it (main#content for #content, but the heading itself for
 * #copy-status, which sits in the footer).
 */
function renderPage(
  name: string,
  pages: readonly string[],
  shellIds: ReadonlySet<string>,
): RenderedPage {
  const file = `docs/${name}.md`;
  const source = read(join(docsDir, `${name}.md`));
  /** Top-level blockquotes that are GitHub alerts, and their kind. */
  const alerts = new WeakMap<Token, AlertKind>();

  const slug = createSlugger();
  const ids = new Set<string>();
  const anchors: Array<[string, string]> = [];
  const headings: Heading[] = [];

  const rewriteHref = (href: string): string => {
    if (/^\s*javascript:/i.test(href)) {
      throw new Error(
        `${file}: link target ${href} is a javascript: URL, which the Content-Security-Policy refuses`,
      );
    }
    if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(href)) return href;
    const hash = href.indexOf("#");
    const path = hash === -1 ? href : href.slice(0, hash);
    const fragment = hash === -1 ? "" : href.slice(hash);
    if (path === "") {
      anchors.push([name, fragment.slice(1)]);
      return href;
    }
    const target = posix.normalize(posix.join("docs", path));
    const page = target.match(/^docs\/([\w-]+)\.md$/)?.[1];
    if (page !== undefined && pages.includes(page)) {
      if (fragment) anchors.push([page, fragment.slice(1)]);
      return `./${page}.html${fragment}`;
    }
    // GitHub resolves the blob URL against the repo root; a target outside the
    // repo, or missing at this head, would publish a 404. The file on disk is
    // the path without its query, percent-decoded; the href keeps both.
    const onDisk = posix.normalize(onDiskPath(target));
    if (onDisk.startsWith("..") || !existsSync(join(root, onDisk))) {
      throw new Error(`${file}: link target ${href} does not exist in the repo`);
    }
    return `${BLOB}${target}${fragment}`;
  };

  const marked = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth }) {
        const text = this.parser.parseInline(tokens, this.parser.textRenderer);
        const id = slug(text);
        if (shellIds.has(id)) {
          throw new Error(
            `${file}: heading "${text}" takes the id #${id}, which the page shell owns`,
          );
        }
        ids.add(id);
        const inner = this.parser.parseInline(tokens);
        if (depth !== 2 && depth !== 3) return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
        // A link inside a heading would nest in the contents list's own link.
        headings.push({ depth, id, html: inner.replace(/<\/?a\b[^>]*>/g, "") });
        // The permalink sits beside the heading, not inside it, so the
        // heading's accessible name stays its own text.
        return (
          `<div class="heading"><h${depth} id="${id}">${inner}</h${depth}>` +
          `<a class="anchor" href="#${id}" aria-label="Link To This Section: ${escapeHtml(text)}">#</a></div>\n`
        );
      },
      // GFM task items render as a static ☑/☐ glyph, not as a disabled native
      // checkbox.
      checkbox({ checked }) {
        return checked ? "☑ " : "☐ ";
      },
      // Every body blockquote is a callout. An alert keeps its kind as a
      // class and a visible label, so a warning never reads as a plain note.
      blockquote(quote) {
        const kind = alerts.get(quote);
        const rest = kind ? quote.tokens.filter((t) => t.type !== "space") : quote.tokens;
        const [first] = rest;
        const inner =
          rest.length === 1 && first?.type === "paragraph"
            ? this.parser.parseInline((first as Tokens.Paragraph).tokens)
            : this.parser.parse(rest);
        if (kind === undefined) return `<div class="note">${inner}</div>\n`;
        const label = `<span class="alert-label">${ALERT_LABELS[kind]}</span>`;
        return `<div class="note alert-${kind}">${label}${inner}</div>\n`;
      },
      // A scrollable code block is a keyboard stop, so it carries a role that
      // allows a name (a bare <pre> is generic and may not have one).
      code({ text, lang }) {
        const word = (lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        const language = CODE_LANGUAGES.get(word);
        const label = language === undefined ? "Code" : `${language} Code`;
        const cls = word === "" ? "" : ` class="language-${escapeHtml(word)}"`;
        return (
          `<div class="code"><pre tabindex="0" role="group" aria-label="${label}">` +
          `<code${cls}>${escapeHtml(text)}\n</code></pre></div>\n`
        );
      },
      link(token) {
        // Rewrite in place, then fall through to marked's own link renderer.
        token.href = rewriteHref(token.href);
        return false;
      },
    },
  });

  const tokens = marked.lexer(source);
  // Raw HTML (block and inline both lex as "html") is the only markup a doc
  // author writes by hand; prose and code are escaped. The callback is
  // synchronous, so the array walkTokens returns holds nothing to await.
  void marked.walkTokens(tokens, (token) => {
    if (token.type === "html") checkInlineCsp(token.raw, file);
  });
  // Alerts are found among top-level blockquotes only: GitHub renders none
  // inside a list or another quote.
  for (const token of tokens) {
    if (token.type !== "blockquote") continue;
    const kind = takeAlert(token as Tokens.Blockquote);
    if (kind) alerts.set(token, kind);
  }
  const next = (from: number): number => {
    let i = from;
    while (tokens[i]?.type === "space") i++;
    return i;
  };

  // H1 + lead blockquote -> hero title and dek.
  const h1At = next(0);
  const h1 = tokens[h1At] as Tokens.Heading | undefined;
  if (h1?.type !== "heading" || h1.depth !== 1) throw new Error(`${file}: must open with an H1`);
  const parser = new marked.Parser(marked.defaults);
  const title = parser.parseInline(h1.tokens, parser.textRenderer);
  const titleHtml = parser.parseInline(h1.tokens);
  let dek = "";
  let dekText = "";
  let bodyAt = next(h1At + 1);
  const lead = tokens[bodyAt] as Tokens.Blockquote | undefined;
  if (lead?.type === "blockquote" && !alerts.has(lead)) {
    const [para] = lead.tokens;
    if (para?.type === "paragraph") {
      const { tokens: inline } = para as Tokens.Paragraph;
      dek = parser.parseInline(inline);
      dekText = parser.parseInline(inline, parser.textRenderer);
    }
    bodyAt = next(bodyAt + 1);
  }
  tokens.splice(0, bodyAt);

  // A hand-written contents list is dropped: the build generates one.
  const isToc = (t: Token): boolean =>
    t.type === "heading" &&
    (t as Tokens.Heading).depth === 2 &&
    /^(?:table of )?contents$/i.test(t.text);
  const tocAt = tokens.findIndex(isToc);
  if (tocAt !== -1) {
    let end = tocAt + 1;
    while (end < tokens.length) {
      const t = tokens[end] as Token;
      if (t.type === "hr") {
        end++;
        break;
      }
      if (t.type === "heading" && (t as Tokens.Heading).depth <= 2) break;
      end++;
    }
    tokens.splice(tocAt, end - tocAt);
  }

  // Without a lead blockquote, the description comes from the first paragraph.
  if (dekText === "") {
    const para = tokens.find((t) => t.type === "paragraph") as Tokens.Paragraph | undefined;
    if (para) dekText = parser.parseInline(para.tokens, parser.textRenderer);
  }
  const description = metaDescription(dekText);
  if (description === "") throw new Error(`${file}: no paragraph to describe the page with`);

  // Rendering the body fills `ids`. Legacy aliases go in only once every real
  // id is known, so an alias can never shadow a heading that appears later on
  // the page. Tables scroll inside themselves, so each is a keyboard stop,
  // named after the nearest heading above it.
  const parsed = marked.parser(tokens);
  const legacyIds = LEGACY_IDS.get(name) ?? new Map<string, string>();
  for (const [heading, legacy] of legacyIds) {
    if (!ids.has(heading)) {
      throw new Error(`${file}: LEGACY_IDS names #${heading}, which no heading has`);
    }
    if (ids.has(legacy) || shellIds.has(legacy)) {
      throw new Error(`${file}: LEGACY_IDS alias #${legacy} is already an id on the page`);
    }
  }
  let section = "";
  const body = parsed
    .replace(/<h[23] id="[^"]+">([\s\S]*?)<\/h[23]>|<table>/g, (match, heading?: string) => {
      if (heading !== undefined) {
        section = stripTags(heading);
        return match;
      }
      const name = section === "" ? "Table" : `${section} Table`;
      return `<div class="tablewrap" role="group" tabindex="0" aria-label="${name}"><table>`;
    })
    .replaceAll("</table>", "</table></div>")
    .replace(/<h[23] id="([^"]+)">/g, (open, id: string) => {
      const legacy = legacyIds.get(id);
      return legacy === undefined
        ? open
        : `${open}<span id="${legacy}" class="legacy-anchor"></span>`;
    });
  const hero =
    `<header class="doc-hero">\n  <h1>${titleHtml}</h1>\n` +
    (dek ? `  <p class="dek">${dek}</p>\n` : "") +
    "</header>\n";
  const content = `${hero}<div class="prose">\n${body}</div>\n`;
  checkEmphasis(content, file);

  return { title, description, content, headings, ids, anchors };
}

/** The in-page contents list: h2 entries with their h3 entries nested under them. */
function renderToc(headings: readonly Heading[]): string {
  if (headings.length === 0) return "";
  const groups: Array<{ head: Heading; subs: Heading[] }> = [];
  for (const heading of headings) {
    const last = groups.at(-1);
    if (heading.depth === 3 && last) last.subs.push(heading);
    else groups.push({ head: heading, subs: [] });
  }
  const item = ({ id, html }: Heading): string => `<a href="#${id}">${html}</a>`;
  const list = groups
    .map(({ head, subs }) => {
      const nested = subs.length
        ? `\n<ol>\n${subs.map((sub) => `<li>${item(sub)}</li>`).join("\n")}\n</ol>\n`
        : "";
      return `<li>${item(head)}${nested}</li>`;
    })
    .join("\n");
  return (
    '<nav class="toc" aria-label="On This Page">\n<details>\n<summary>On This Page</summary>\n' +
    `<ol>\n${list}\n</ol>\n</details>\n</nav>`
  );
}

/** Previous and next links, in the nav's reading order. */
function renderPager(name: string, order: readonly string[], titles: Map<string, string>): string {
  const at = order.indexOf(name);
  const link = (page: string | undefined, rel: "prev" | "next"): string => {
    if (page === undefined) return "";
    const dir = rel === "prev" ? "Previous" : "Next";
    const title = escapeHtml(titles.get(page) ?? page);
    return `<a href="./${page}.html" rel="${rel}"><span class="dir">${dir}</span><span class="title">${title}</span></a>`;
  };
  const links = link(order[at - 1], "prev") + link(order[at + 1], "next");
  return links ? `<nav class="pager" aria-label="Previous And Next Pages">${links}</nav>` : "";
}

/**
 * The landing page's doc cards each name their page by its H1. Fails unless
 * every page has exactly one card and each card's title is that H1.
 */
function checkDocCards(index: string, titles: Map<string, string>, file: string): void {
  // Every link in the Documentation section is a card, whatever its attributes.
  const list = index.match(/<section class="section doc-list"[\s\S]*?<\/section>/)?.[0] ?? "";
  const cards = [
    ...list.matchAll(/<a\b[^>]*\shref="\.\/([\w-]+)\.html"[^>]*>([\s\S]*?)<\/a>/g),
  ].map(
    ([, page = "", inner = ""]) =>
      [page, inner.match(/<strong>([\s\S]*?)<\/strong>/)?.[1] ?? ""] as const,
  );
  const problems: string[] = [];
  for (const [page, title] of titles) {
    const mine = cards.filter((card) => card[0] === page);
    const shown = mine[0] ? stripTags(mine[0][1]).trim() : "";
    if (mine.length !== 1) problems.push(`${page}: ${mine.length} cards`);
    else if (shown !== escapeHtml(title))
      problems.push(`${page}: card says "${shown}", H1 is "${title}"`);
  }
  if (problems.length > 0)
    throw new Error(`${file}: doc cards out of sync:\n  ${problems.join("\n  ")}`);
}

/**
 * The latest release: package.json's version, dated by its CHANGELOG.md
 * heading. CHANGELOG.md must keep an `## [Unreleased]` section, which the hero
 * links to. The landing page may carry one `<data value>` naming a proposed
 * next version: it is optional, more than one is an error, and a present one
 * must be newer than the release and not yet a CHANGELOG release.
 */
function latestRelease(index: string, changelog: string, file: string): string {
  const { version } = pkg;
  const dated = new RegExp(`^## \\[${RegExp.escape(version)}\\] - (\\d{4}-\\d{2}-\\d{2})$`, "m");
  const date = changelog.match(dated)?.[1];
  if (date === undefined) {
    throw new Error(
      `CHANGELOG.md: no "## [${version}] - YYYY-MM-DD" heading for package.json's version`,
    );
  }
  if (!/^## \[Unreleased\](?:\([^)]*\))?[ \t]*$/m.test(changelog)) {
    throw new Error(`CHANGELOG.md: no [Unreleased] section, which ${file} links to`);
  }
  const proposed = [...index.matchAll(/<data value="(\d+\.\d+\.\d+)">/g)].map(
    (m) => m[1] as string,
  );
  if (proposed.length > 1) {
    throw new Error(
      `${file}: expected at most one <data value="x.y.z"> next version, found ${proposed.length}`,
    );
  }
  const [nextVersion] = proposed;
  if (nextVersion !== undefined) {
    if (compareVersions(nextVersion, version) <= 0) {
      throw new Error(
        `${file}: proposed version ${nextVersion} is not newer than the release ${version}`,
      );
    }
    // Any release heading counts, with or without a leading v or a date; a
    // pre-release heading (`## [0.16.0-rc.1]`) does not release its x.y.z.
    const released = [...changelog.matchAll(/^## \[?v?(\d+\.\d+\.\d+)(?![-+.\w])/gm)].map(
      (m) => m[1],
    );
    if (released.includes(nextVersion)) {
      throw new Error(
        `${file}: the hero says ${nextVersion} is unreleased work, but CHANGELOG.md already releases it`,
      );
    }
  }
  const tag = `v${escapeHtml(version)}`;
  return `<a href="${REPO}/releases/tag/${tag}">${tag}</a>, published <time datetime="${date}">${date}</time>`;
}

/**
 * Fails unless every `vX.Y.Z` in the landing page's claims section (its claim
 * tags and the sentence that explains them) is a dated CHANGELOG.md release,
 * and every `vX.Y.Z (YYYY-MM-DD)` there carries that release's date. A version
 * elsewhere on the page, such as a dependency's, is not a SWARM release claim.
 */
function checkReleaseClaims(index: string, changelog: string, file: string): void {
  const claimsHtml = index.match(/<section class="section claims"[\s\S]*?<\/section>/)?.[0];
  if (claimsHtml === undefined) throw new Error(`${file}: no <section class="section claims">`);
  const dates = new Map(
    [...changelog.matchAll(/^## \[([^\]]+)\] - (\d{4}-\d{2}-\d{2})$/gm)].map(
      ([, version = "", date = ""]) => [version, date],
    ),
  );
  const claims = claimsHtml.matchAll(
    /\bv(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?: \((\d{4}-\d{2}-\d{2})\))?/g,
  );
  const problems = [...claims].flatMap(([claim, version = "", date]) => {
    const released = dates.get(version);
    if (released === undefined) return [`${claim}: no "## [${version}] - YYYY-MM-DD" release`];
    if (date !== undefined && date !== released) return [`${claim}: released ${released}`];
    return [];
  });
  if (problems.length > 0) {
    throw new Error(`${file}: versions out of sync with CHANGELOG.md:\n  ${problems.join("\n  ")}`);
  }
}

/**
 * Fails unless every `blob/main/` link in a hand-written page names a file in
 * the repo, its query dropped and its percent-escapes decoded.
 */
function checkBlobLinks(html: string, file: string): void {
  const missing = [...html.matchAll(new RegExp(`href="${RegExp.escape(BLOB)}([^"#?]+)`, "g"))]
    .map(([, target = ""]) => posix.normalize(onDiskPath(target)))
    .filter((target) => target.startsWith("..") || !existsSync(join(root, target)));
  if (missing.length > 0) {
    throw new Error(
      `${file}: blob/main/ link to a file that does not exist: ${missing.join(", ")}`,
    );
  }
}

const pages = readdirSync(docsDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
  .map((entry) => basename(entry.name, ".md"))
  .sort();
if (pages.length === 0) throw new Error("docs/: no pages found");

const missingAssets = ASSETS.filter((asset) => !existsSync(join(siteDir, asset)));
if (missingAssets.length > 0) throw new Error(`site/: missing ${missingAssets.join(", ")}`);
for (const asset of ["site.css", "site.js", "favicon.svg", "mark.svg"]) {
  checkNoExternalResources(read(join(siteDir, asset)), `site/${asset}`);
}
checkNoExternalScript(read(join(siteDir, "site.js")), "site/site.js");

const template = read(join(siteDir, "_template.html"));
const index = read(join(siteDir, "index.html"));
for (const [file, html] of [
  ["site/_template.html", template],
  ["site/index.html", index],
] as const) {
  for (const script of inlineScripts(html)) checkNoExternalScript(script, file);
  checkInlineCsp(html, file);
  checkBlobLinks(html, file);
}
const order = checkNav(template, pages, "site/_template.html");
checkNav(index, pages, "site/index.html");
// The landing page repeats the template's nav by hand; order, labels and any
// other link must match, so every page shows one navigation.
if (index.match(NAV)?.[0] !== template.match(NAV)?.[0]) {
  throw new Error(
    `site/index.html: its <nav class="nav"> differs from site/_template.html's; the two must be identical`,
  );
}

/** Ids the page shell already uses; no heading may take one. */
const shellIds = new Set(template.matchAll(/\sid="([^"]+)"/g).map(([, id = ""]) => id));
const rendered = new Map(pages.map((page) => [page, renderPage(page, pages, shellIds)]));
const titles = new Map([...rendered].map(([page, { title }]) => [page, title]));

// Every heading anchor a page links to must exist on the target page.
const broken = [...rendered].flatMap(([page, { anchors }]) =>
  anchors
    .filter(([target, id]) => !rendered.get(target)?.ids.has(id))
    .map(([target, id]) => `  docs/${page}.md -> ${target}.md#${id}`),
);
if (broken.length > 0) {
  throw new Error(`Broken heading anchors:\n${broken.join("\n")}`);
}
// The same for the landing page's deep links: into the docs, and to its own
// ids (`#today`, `./index.html#today`). A fragment that does not decode is
// broken too.
const indexIds = new Set(index.matchAll(/\sid="([^"]+)"/g).map(([, id = ""]) => id));
const indexBroken = [...index.matchAll(/href="(?:\.\/([\w-]+)\.html)?#([^"]+)"/g)]
  .filter(([, page = "index", id = ""]) => {
    const decoded = tryDecode(id);
    if (decoded === undefined) return true;
    return !(page === "index" ? indexIds : rendered.get(page)?.ids)?.has(decoded);
  })
  .map(([, page = "index", id]) => `  site/index.html -> ${page}.html#${id}`);
if (indexBroken.length > 0) {
  throw new Error(`Broken landing-page anchors:\n${indexBroken.join("\n")}`);
}

checkDocCards(index, titles, "site/index.html");
const changelog = read(join(root, "CHANGELOG.md"));
checkReleaseClaims(index, changelog, "site/index.html");
const indexDescription = index.match(/<meta name="description" content="([^"]*)">/)?.[1];
if (indexDescription === undefined) {
  throw new Error('site/index.html: no <meta name="description">');
}
// The description is already escaped, as metaTags expects; og:title is the
// bare site name, without the " · SWARM Orchestrator" a docs page appends.
let indexHtml = fillOnce(
  index,
  LATEST_RELEASE,
  latestRelease(index, changelog, "site/index.html"),
  "site/index.html",
);
indexHtml = fillOnce(
  indexHtml,
  META,
  metaTags("SWARM Orchestrator", indexDescription, SITE_URL),
  "site/index.html",
);
checkCsp(indexHtml, "site/index.html");
checkNoExternalResources(indexHtml, "site/index.html");

// The content goes in last, so text in a doc can never be mistaken for a
// placeholder of the shell.
const output = new Map(
  [...rendered].map(([page, { title, description, content, headings }]) => {
    const file = "site/_template.html";
    let html = fillOnce(template, TITLE, escapeHtml(title), file);
    html = fillOnce(html, DESCRIPTION, escapeHtml(description), file);
    html = fillOnce(
      html,
      META,
      metaTags(
        `${escapeHtml(title)} · SWARM Orchestrator`,
        escapeHtml(description),
        `${SITE_URL}${page}.html`,
      ),
      file,
    );
    html = fillOnce(html, EDIT_URL, `${EDIT}docs/${page}.md`, file);
    html = fillOnce(html, TOC, renderToc(headings), file);
    html = fillOnce(html, PAGER, renderPager(page, order, titles), file);
    html = markCurrent(html, page, file);
    html = fillOnce(html, CONTENT, content, file);
    checkCsp(html, `dist-site/${page}.html`);
    checkNoExternalResources(html, `dist-site/${page}.html`);
    return [page, html];
  }),
);

// The 404 page: the docs shell with every local reference root-absolute, since
// GitHub Pages serves it for a miss at any depth. It is not in the nav or
// the pager, and checkNav has already run on the template.
const notFound = ((): string => {
  const file = "site/_template.html";
  const title = "Page Not Found";
  const description = "This page does not exist; the documentation index lists every page.";
  let html = fillOnce(template, TITLE, title, file);
  html = fillOnce(html, DESCRIPTION, description, file);
  html = fillOnce(html, META, metaTags(`${title} · SWARM Orchestrator`, description, null), file);
  const footers = html.match(/<footer class="doc-foot">[\s\S]*?<\/footer>/g) ?? [];
  if (footers.length !== 1) {
    throw new Error(
      `${file}: expected exactly one <footer class="doc-foot">, found ${footers.length}`,
    );
  }
  html = html.replace(footers[0] ?? "", "");
  html = fillOnce(html, TOC, "", file);
  html = fillOnce(
    html,
    CONTENT,
    `<h1>${title}</h1>\n<p>No page lives at this address. It may have been renamed or removed.</p>\n` +
      '<p><a href="./index.html">Back To The SWARM Orchestrator Index</a></p>',
    file,
  );
  html = html.replace(/\b(href|src)="\.\//g, `$1="/Swarm/`);
  html = html.replace(/\bsrcset="[^"]+"/g, (set) => set.replaceAll("./", "/Swarm/"));
  checkCsp(html, "dist-site/404.html");
  checkNoExternalResources(html, "dist-site/404.html");
  return html;
})();

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const [page, html] of output) writeFileSync(join(outDir, `${page}.html`), html);
writeFileSync(join(outDir, "index.html"), indexHtml);
writeFileSync(join(outDir, "404.html"), notFound);
for (const asset of ASSETS) copyFileSync(join(siteDir, asset), join(outDir, asset));

console.log(
  `dist-site/: index.html + ${pages.length} pages (${pages.join(", ")}) at v${pkg.version}`,
);
