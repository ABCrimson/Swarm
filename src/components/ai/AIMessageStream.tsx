import { useDeferredValue } from "react";
import { CodeText, MAX_MARKED_RUNS, type PaintToken, paintSpelled } from "#components/ui/CodeText";
import {
  escapeForDisplay,
  type SpelledText,
  settledStreamText,
  spellInvisibleInCode,
} from "#lib/display-escape";

interface AIMessageStreamProps {
  /** The raw (possibly still streaming) text content. */
  readonly content: string;
  /** Whether more text is still arriving — shows the cursor and marks the block busy. */
  readonly isStreaming: boolean;
}

// ── Styles (utilities; literals with no token wait for the W4.8 design direction (docs/roadmap.md)) ──

const CONTAINER =
  "relative rounded-md border border-border bg-surface-2/60 px-4 py-3 font-sans text-(length:--text-md) leading-[1.7] wrap-anywhere whitespace-pre-wrap text-[oklch(0.88_0.03_220)] backdrop-blur-[12px] backdrop-saturate-150";

const CODE_BLOCK =
  "scroll-area my-2 block overflow-x-auto rounded-[6px] border border-[oklch(0.20_0.03_220)] bg-surface-0 px-3.5 py-3 font-mono text-[13px] leading-[1.6] text-fg [tab-size:2]";

const INLINE_CODE_CLASS =
  "rounded-sm bg-[oklch(0.12_0.02_220)] px-1.5 py-0.5 font-mono text-[0.9em] text-plasma";

const CURSOR =
  "ml-0.5 inline-block h-[1.2em] w-0.5 bg-plasma align-text-bottom motion-safe:animate-[cursor-blink_1s_step-end_infinite]";

const LANG_LABEL =
  "mb-1.5 block font-display text-(length:--text-md) font-semibold tracking-[-0.01em] text-[oklch(0.62_0.08_205)]";

const TOKEN_CLASSES = {
  string: "text-lime",
  comment: "text-[oklch(0.62_0.03_220)] italic",
  number: "text-amber",
  keyword: "text-[oklch(0.72_0.20_290)]",
} as const;

// ── Keyword Highlighting ────────────────────────────

const CODE_KEYWORDS = new Set([
  // JavaScript / TypeScript
  "const",
  "let",
  "var",
  "function",
  "return",
  "if",
  "else",
  "for",
  "while",
  "import",
  "export",
  "from",
  "async",
  "await",
  "class",
  "new",
  "this",
  "try",
  "catch",
  "throw",
  "finally",
  "switch",
  "case",
  "break",
  "default",
  "type",
  "interface",
  "enum",
  "extends",
  "implements",
  "readonly",
  "true",
  "false",
  "null",
  "undefined",
  "void",
  "never",
  // Rust
  "fn",
  "mut",
  "pub",
  "struct",
  "impl",
  "use",
  "mod",
  "match",
  // Python
  "def",
  "self",
  "None",
  "True",
  "False",
  "yield",
  "lambda",
]);

/** Languages whose line comments start with `#`; everywhere else `#` is code (`#[derive]`, `#fff`, `#include`). */
const HASH_COMMENT_LANGUAGES = new Set([
  "python",
  "py",
  "sh",
  "bash",
  "zsh",
  "shell",
  "console",
  "yaml",
  "yml",
  "toml",
  "ruby",
  "rb",
  "r",
  "perl",
  "dockerfile",
  "powershell",
  "ps1",
  "ini",
  "conf",
]);

/** The `TOKEN_CLASSES` entry for one code token, or `undefined` for a token drawn plain. */
function tokenClass(token: string, hashComments: boolean): string | undefined {
  if (token.startsWith(hashComments ? "#" : "//")) return TOKEN_CLASSES.comment;
  if (/^(["`]|'.*'$)/.test(token) && token.length > 1) return TOKEN_CLASSES.string;
  if (/^\d+\.?\d*$/.test(token)) return TOKEN_CLASSES.number;
  if (CODE_KEYWORDS.has(token)) return TOKEN_CLASSES.keyword;
  return undefined;
}

/**
 * One code line cut into tokens, each with its `TOKEN_CLASSES` entry, for
 * `paintSpelled`; joined, the tokens are exactly the line. An apostrophe that
 * opens no string is matched before single-quoted strings, so it doesn't
 * swallow the rest of the line: a lifetime (`'a`) in Rust, and elsewhere only
 * an English contraction's (`don't`, `I'm`), as in markup or untagged output.
 * `//` starts a comment only where `#` does not (it divides in Python), also
 * right after other punctuation (`foo();// note`), but not after a colon or a
 * slash, so the `//` of a URL (`https://`, `file:///`) stays plain.
 */
function highlightCodeLine(line: string, language: string | undefined): PaintToken[] {
  const hashComments = language !== undefined && HASH_COMMENT_LANGUAGES.has(language);
  const isRust = language === "rust" || language === "rs";
  // An unterminated quote runs to the end of the line as one token, so no
  // match is retried from every quote; the trailing `.` alternative still
  // guarantees every other character (a lone backtick) lands in some token.
  const tokenPattern = hashComments
    ? /((?:^|(?<=\s))#.*$|"(?:[^"\\]|\\.)*"?|(?<=[A-Za-z]{2}|\bI)'(?:t|s|re|ll|ve|d|m)\b(?!')|'(?:[^'\\]|\\.)*'?|`[^`]*`|\d+(?:\.\d+)?\b|\b\w+\b|[^\w\s"'`]+|\s+|.)/g
    : isRust
      ? /(\/\/.*$|"(?:[^"\\]|\\.)*"?|'[A-Za-z_]\w*\b(?!')|'(?:[^'\\]|\\.)*'?|`[^`]*`|\d+(?:\.\d+)?\b|\b\w+\b|(?:(?!(?<![:/])\/\/)[^\w\s"'`])+|\s+|.)/g
      : /(\/\/.*$|"(?:[^"\\]|\\.)*"?|(?<=[A-Za-z]{2}|\bI)'(?:t|s|re|ll|ve|d|m)\b(?!')|'(?:[^'\\]|\\.)*'?|`[^`]*`|\d+(?:\.\d+)?\b|\b\w+\b|(?:(?!(?<![:/])\/\/)[^\w\s"'`])+|\s+|.)/g;
  return line
    .matchAll(tokenPattern)
    .map(([token]): PaintToken => {
      const className = tokenClass(token, hashComments);
      return className === undefined ? { value: token } : { value: token, className };
    })
    .toArray();
}

// ── Content Parser ──────────────────────────────────

interface ParsedSegment {
  readonly type: "text" | "code_block" | "inline_code";
  readonly content: string;
  readonly language?: string | undefined;
  /** Offset of this segment's start within the raw source string — stable React key. */
  readonly start: number;
}

/**
 * A fenced code block: any info string (` ```ts title=x `, ` ```c++ `),
 * LF or CRLF, and — while a reply is still streaming — an unclosed
 * trailing fence, which renders as code instead of raw backticks. A fence
 * opens only at the start of a line, after any indent, quote or list markers,
 * and closes only on a line holding a fence at least as long as the opener,
 * so backticks inside prose or a code line, or a shorter fence inside a
 * longer one, end nothing. The match
 * takes the line break that ends the closing fence: the prose before a block
 * ends in a line break that draws no line, so the prose after it starts
 * without one, and a block between two blank lines has one blank line's gap
 * on each side.
 */
const CODE_FENCE =
  /(?=`{3})(?<=^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,})([^\n`]*)\r?\n([\s\S]*?)(?:^[ \t>]*\1`*[ \t]*(?:\r?\n|(?![\s\S]))|(?![\s\S]))/gm;
/** Inline code between two runs of the same number of backticks, so a longer run can hold a shorter one. */
const INLINE_CODE = /(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g;

function parseInlineCode(text: string, baseOffset: number): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_CODE)) {
    if (match.index > last) {
      segments.push({
        type: "text",
        content: text.slice(last, match.index),
        start: baseOffset + last,
      });
    }
    segments.push({
      type: "inline_code",
      content: match[2] ?? "",
      start: baseOffset + match.index,
    });
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    segments.push({ type: "text", content: text.slice(last), start: baseOffset + last });
  }
  return segments;
}

export function parseContent(raw: string): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  let last = 0;
  for (const match of raw.matchAll(CODE_FENCE)) {
    if (match.index > last) segments.push(...parseInlineCode(raw.slice(last, match.index), last));
    segments.push({
      type: "code_block",
      content: (match[3] ?? "").replace(/\r?\n$/, ""),
      language: match[2]?.trim().split(/\s+/)[0]?.toLowerCase() || undefined,
      start: match.index,
    });
    last = match.index + match[0].length;
  }
  if (last < raw.length) segments.push(...parseInlineCode(raw.slice(last), last));
  return segments;
}

/**
 * One spelled and highlighted code line. Its props are strings, so the React
 * Compiler returns the cached line while they are unchanged: a streamed delta
 * tokenises again only the lines whose text changed.
 */
function CodeLine({
  text,
  language,
}: {
  readonly text: string;
  readonly language: string | undefined;
}): React.ReactElement {
  const spelled = spellInvisibleInCode(text);
  return (
    <span>
      {paintSpelled(spelled, highlightCodeLine(spelled.text, language))}
      {"\n"}
    </span>
  );
}

function CodeBlock({ segment }: { readonly segment: ParsedSegment }): React.ReactElement {
  const lines: { readonly key: number; readonly text: string }[] = [];
  let offset = segment.start;
  for (const text of segment.content.split(/\r?\n/)) {
    lines.push({ key: offset, text });
    offset += text.length + 1;
  }
  return (
    <pre
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a horizontally scrollable block must be keyboard-focusable so it can be scrolled without a mouse (WCAG 2.1.1); WebKit (WKWebView, WebKitGTK) does not focus scroll containers natively.
      tabIndex={0}
      className={CODE_BLOCK}
    >
      {segment.language && <span className={LANG_LABEL}>{escapeForDisplay(segment.language)}</span>}
      <code>
        {lines.map((line) => (
          <CodeLine key={line.key} text={line.text} language={segment.language} />
        ))}
      </code>
    </pre>
  );
}

/** A segment ready to paint: a code block as parsed, or prose or inline code spelled, with how many of its runs it may still mark. */
type SegmentPaint =
  | { readonly type: "code_block"; readonly segment: ParsedSegment }
  | {
      readonly type: "text" | "inline_code";
      readonly start: number;
      readonly spelled: SpelledText;
      readonly maxMarked: number;
    };

/**
 * Spells every prose and inline-code segment and hands each what is left of
 * one budget of `MAX_MARKED_RUNS` marks, in reading order. They all flow on
 * the container's lines, so a reply alternating prose and inline code puts
 * every mark on one line however few each segment holds. A code block takes
 * nothing from it: its lines each paint with their own budget.
 */
function paintSegments(segments: readonly ParsedSegment[]): SegmentPaint[] {
  let left = MAX_MARKED_RUNS;
  const paints: SegmentPaint[] = [];
  for (const segment of segments) {
    if (segment.type === "code_block") {
      paints.push({ type: "code_block", segment });
      continue;
    }
    const spelled = spellInvisibleInCode(segment.content);
    paints.push({ type: segment.type, start: segment.start, spelled, maxMarked: left });
    left = Math.max(0, left - spelled.runs.length);
  }
  return paints;
}

// ── Component ───────────────────────────────────────

/**
 * Renders (streaming) AI text with lightweight markdown: fenced code
 * blocks with OKLCH keyword highlighting and inline code. Prose and code
 * go through `spellInvisibleInCode` (a code line before it is tokenized)
 * and a code block's language label through `escapeForDisplay`, so no bidi
 * control, zero-width or other invisible character in a reply reaches the
 * screen raw, except the joiners, emoji variation selectors and tag
 * characters of an RGI emoji or an Arabic, Syriac or Indic word
 * (`keptInvisibles`). Each spelled character is drawn as a marked escape
 * (`#components/ui/CodeText`) up to `MAX_MARKED_RUNS`: the prose and inline
 * code of one reply share one budget, and each code-block line has its own;
 * any after that stay spelled, unmarked. In a code line the mark sits
 * beside the tokens' coloured pieces, never inside one, so a string or number
 * keeps its colour around it. The escapers run on the whole text received so far,
 * never on one chunk; while it streams, a last grapheme cluster the next
 * chunk may complete waits for it (`settledStreamText`). While
 * streaming it shows a blinking cursor (a `motion-safe` class, so it
 * honours reduced motion) and is `aria-busy`; `useDeferredValue` keeps
 * input responsive while text arrives quickly.
 */
export function AIMessageStream({
  content,
  isStreaming,
}: AIMessageStreamProps): React.ReactElement {
  const deferredContent = useDeferredValue(content);
  const segments = paintSegments(
    parseContent(isStreaming ? settledStreamText(deferredContent) : deferredContent),
  );

  return (
    <div className={CONTAINER} aria-busy={isStreaming || undefined}>
      {segments.map((paint) => {
        switch (paint.type) {
          case "code_block":
            return <CodeBlock key={`seg-${paint.segment.start}`} segment={paint.segment} />;
          case "inline_code":
            return (
              <code key={`seg-${paint.start}`} className={INLINE_CODE_CLASS}>
                <CodeText text={paint.spelled} maxMarked={paint.maxMarked} />
              </code>
            );
          default:
            return (
              <span key={`seg-${paint.start}`}>
                <CodeText text={paint.spelled} maxMarked={paint.maxMarked} />
              </span>
            );
        }
      })}
      {isStreaming && <span className={CURSOR} aria-hidden="true" />}
    </div>
  );
}
