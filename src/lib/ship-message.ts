/**
 * Deterministic Conventional-Commit message generator — the ship flow's
 * zero-AI-dependency default. Type is inferred from the changed file
 * paths (all under `docs/` or Markdown → `docs`, all known config/
 * lockfile shapes → `chore`, anything else → `feat`), and the summary is
 * built from the file list + diff stat. The result seeds an editable
 * textarea; it is not meant to be the final word. No AI commit-message
 * generator exists: the only AI-written ship text is the optional PR-body
 * prose from `#lib/ship-causal`'s `generateCausalProse`.
 *
 * Unlike the rest of this app's UI copy, the generated message follows
 * the usual Conventional Commits style (lowercase `type:` prefix and
 * lowercase imperative summary, e.g. `feat: update 3 files`) rather than
 * Title Case — Title Case is a house rule for UI labels, not for git
 * commit content a reviewer will read in `git log`.
 *
 * @module ship-message
 */

import { pluralize } from "#lib/format";
import type { ShipPreflight, StagingMode } from "#store/types";

const MAX_LISTED_FILES = 20;

/** A path with a control character (git -z gives newlines raw) is shown JSON-quoted so it cannot add lines or trailers to the message. */
const CONTROL_CHAR_RE = /\p{Cc}/u;

function displayPath(path: string): string {
  return CONTROL_CHAR_RE.test(path) ? JSON.stringify(path) : path;
}

/** Path shapes that infer a `chore` commit when every changed file matches one. */
const CHORE_PATH_MARKERS = [
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "cargo.toml",
  "cargo.lock",
  ".gitignore",
  ".github/",
  "tsconfig",
  "biome.json",
  "vite.config",
  "vitest.config",
  "playwright.config",
];

function isDocsPath(path: string): boolean {
  return path.startsWith("docs/") || path.toLowerCase().endsWith(".md");
}

function isChorePath(path: string): boolean {
  const lower = path.toLowerCase();
  return CHORE_PATH_MARKERS.some((marker) => lower.includes(marker));
}

/** Infers a Conventional Commit type from the set of changed paths. `feat` is the fallback when the set is mixed or empty. */
export function inferCommitType(paths: readonly string[]): "docs" | "chore" | "feat" {
  if (paths.length === 0) return "feat";
  if (paths.every(isDocsPath)) return "docs";
  if (paths.every(isChorePath)) return "chore";
  return "feat";
}

/**
 * The deduplicated set of paths a ship in `mode` would commit, minus
 * anything the deny list skipped: only the index in `"staged"` mode, every
 * changed file in `"all"` mode. A preflight lists the unstaged and
 * untracked files in both modes, so the mode has to be applied here.
 */
export function shippableCandidatePaths(preflight: ShipPreflight, mode: StagingMode): string[] {
  const changed = new Set(
    mode === "staged"
      ? preflight.staged
      : [...preflight.staged, ...preflight.unstaged, ...preflight.untracked],
  );
  const skipped = new Set(preflight.skipped.map((s) => s.path));
  return [...changed.difference(skipped)];
}

/**
 * Generates a deterministic Conventional-Commit message from a ship
 * preflight: `<type>: <summary>` followed by a diff-stat line and a
 * capped list of the files a commit in `mode` would contain.
 */
export function generateCommitMessage(preflight: ShipPreflight, mode: StagingMode): string {
  const paths = shippableCandidatePaths(preflight, mode);
  const type = inferCommitType(paths);
  const { filesChanged, insertions, deletions } = preflight.diffStat;
  const files = pluralize("file", filesChanged);

  const [onlyPath] = paths;
  const summary =
    paths.length === 1 && onlyPath !== undefined
      ? `update ${displayPath(onlyPath)}`
      : `update ${files}`;
  const lines = [`${type}: ${summary}`, "", `+${insertions}/-${deletions} across ${files}.`];

  if (paths.length > 0) {
    lines.push(
      "",
      "Changed:",
      ...paths.slice(0, MAX_LISTED_FILES).map((path) => `- ${displayPath(path)}`),
    );
    if (paths.length > MAX_LISTED_FILES) {
      lines.push(`- ...and ${paths.length - MAX_LISTED_FILES} more`);
    }
  }

  return lines.join("\n");
}
