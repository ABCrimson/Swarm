import { type CSSProperties, use } from "react";
import { escapeForDisplay, escapeInvisibleInCode, escapePathForDisplay } from "#lib/display-escape";
import { basename, type FilePreview, formatBytes, MAX_PREVIEW_BYTES } from "#lib/file-preview";
import { tokenizeJson } from "#lib/syntax-highlight";

/** JSON above this size renders as plain text: one span per coloured token gets expensive. */
const MAX_HIGHLIGHT_CHARS = 256 * 1024;

/** A file chosen in the tree, with the (possibly still pending) read of its contents. */
export interface FileSelection {
  readonly path: string;
  readonly preview: Promise<FilePreview>;
}

interface FileViewerProps {
  readonly selection: FileSelection;
  /** A newer selection is loading; the current file stays visible, dimmed. */
  readonly pending?: boolean;
}

/**
 * Read-only file viewer: a header with the file name, then the contents
 * with line numbers. JSON and JSONC files are syntax-highlighted, comments
 * included; the tokenizer is lossless, and the viewer still falls back to
 * plain text if its tokens ever failed to reproduce the text.
 *
 * A notice takes the contents' place for a file that cannot be shown: an
 * alert for a failed read, a status for a binary or too-large file
 * (`NoticeRegion`).
 *
 * The header (`escapeForDisplay`, `escapePathForDisplay` on its tooltip),
 * a read error (`escapeForDisplay`) and the contents
 * (`escapeInvisibleInCode`, before line counting and tokenizing) all go
 * through `#lib/display-escape`, so a bidi control, zero-width character or
 * lone carriage return in a worker-written file shows as a visible escape
 * instead of reordering or hiding the code. The escaped text is what is
 * drawn, so it is also what a copy takes.
 *
 * Suspends on `selection.preview` via `use()`; render it inside a
 * `<Suspense>`. The header and body always come from the same
 * selection, so the old file never shows under the new name.
 *
 * The body is one text node for the gutter and one for the text (or
 * one span per coloured JSON token, with whitespace as bare text), not
 * a DOM row per line, so a large file cannot flood the webview with
 * nodes.
 */
export function FileViewer({ selection, pending = false }: FileViewerProps): React.ReactElement {
  const preview = use(selection.preview);
  const notice = noticeFor(preview);

  return (
    <div
      className="flex h-full flex-col bg-surface-0 transition-opacity data-pending:opacity-60"
      data-pending={pending || undefined}
      aria-busy={pending || undefined}
    >
      <p
        className="truncate border-border border-b bg-surface-1/60 px-4 py-2 font-mono text-fg-muted text-sm"
        title={escapePathForDisplay(selection.path)}
      >
        {escapeForDisplay(basename(selection.path))}
      </p>
      <NoticeRegion role="status" notice={notice} path={selection.path} />
      <NoticeRegion role="alert" notice={notice} path={selection.path} />
      {preview.kind === "text" && (
        <TextView
          name={basename(selection.path)}
          text={preview.text}
          highlight={isJsonPath(selection.path)}
        />
      )}
    </div>
  );
}

/** What the viewer shows in place of a file's contents, and the live region that carries it. */
interface Notice {
  readonly role: "status" | "alert";
  readonly text: string;
}

/** The notice for a file that cannot be shown: an `alert` for a read that failed, a `status` for a binary or too-large file; `null` for text. */
function noticeFor(preview: FilePreview): Notice | null {
  switch (preview.kind) {
    case "error":
      return {
        role: "alert",
        text: `Could Not Read This File: ${escapeForDisplay(preview.message)}`,
      };
    case "binary":
      return { role: "status", text: "Binary File — Not Shown" };
    case "too-large":
      return {
        role: "status",
        text: `File Too Large To Preview (${formatBytes(preview.bytes)}; The Limit Is ${formatBytes(MAX_PREVIEW_BYTES)})`,
      };
    case "text":
      return null;
  }
}

/**
 * A live region, like the file tree's notices, that stays mounted while the
 * viewer does: empty, with no height, while contents show, and holding the
 * notice of its role otherwise. A screen reader tracks a region that already
 * exists and may say nothing for one inserted with its text already in it,
 * so a new selection replaces the notice node inside the region (keyed by the
 * file's path) rather than the region, and that addition is a change even
 * when a second binary or too-large file has the same text. The viewer, and
 * so the region, mounts with the first file it shows; the workspace panel
 * swaps every later selection in place.
 */
function NoticeRegion({
  role,
  notice,
  path,
}: {
  readonly role: Notice["role"];
  readonly notice: Notice | null;
  readonly path: string;
}): React.ReactElement {
  return (
    <div role={role}>
      {notice?.role === role && (
        <p key={path} className={`p-4 text-md ${role === "alert" ? "text-rose" : "text-fg-muted"}`}>
          {notice.text}
        </p>
      )}
    </div>
  );
}

function isJsonPath(path: string): boolean {
  return /\.jsonc?$/i.test(path);
}

function TextView({
  name,
  text,
  highlight,
}: {
  readonly name: string;
  readonly text: string;
  readonly highlight: boolean;
}): React.ReactElement {
  const shown = escapeInvisibleInCode(text);
  const lineCount = shown.split("\n").length;
  const gutter = Array.from({ length: lineCount }, (_, i) => i + 1).join("\n");
  const tokens = highlight && shown.length <= MAX_HIGHLIGHT_CHARS ? tokenizeJson(shown) : null;
  const faithful = tokens !== null && tokens.map((t) => t.value).join("") === shown;

  return (
    // The pane clips overflow and the sticky gutter paints over anything drawn
    // inside the scroller, so the section's focus ring is this non-scrolling
    // wrapper's overlay, above the gutter and inside the edge.
    <div className="relative flex min-h-0 flex-1 after:pointer-events-none after:absolute after:inset-0 after:z-10 has-focus-visible:after:outline-2 has-focus-visible:after:-outline-offset-2 has-focus-visible:after:outline-plasma">
      <section
        aria-label={`Contents Of ${escapeForDisplay(name)}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable so it can be scrolled without a mouse (WCAG 2.1.1).
        tabIndex={0}
        className="scroll-area flex flex-1 overflow-auto py-3 font-mono text-md leading-relaxed focus-visible:outline-none"
      >
        <pre
          aria-hidden="true"
          className="sticky left-0 min-h-full shrink-0 self-start select-none bg-surface-0 pr-4 pl-4 text-right text-fg-dim min-w-(--gutter-width)"
          style={{ "--gutter-width": `${String(lineCount).length + 2}ch` } as CSSProperties}
        >
          {gutter}
        </pre>
        <pre className="pr-4 text-fg">
          {faithful
            ? tokens.map((token, i) =>
                token.type === "whitespace" ? (
                  token.value
                ) : (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional and never reorder
                    key={i}
                    className="text-(--token-color)"
                    style={{ "--token-color": token.color } as CSSProperties}
                  >
                    {token.value}
                  </span>
                ),
              )
            : shown}
        </pre>
      </section>
    </div>
  );
}
