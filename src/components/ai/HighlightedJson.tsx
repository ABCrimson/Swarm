import type { CSSProperties } from "react";
import { escapeInvisibleInCode } from "#lib/display-escape";
import { type HighlightToken, tokenizeJson } from "#lib/syntax-highlight";

/** Pairs each token with its character offset in the source — a stable, data-derived React key. */
function keyByOffset(tokens: readonly HighlightToken[]): (HighlightToken & { key: number })[] {
  const keyed: (HighlightToken & { key: number })[] = [];
  let offset = 0;
  for (const token of tokens) {
    keyed.push({ ...token, key: offset });
    offset += token.value.length;
  }
  return keyed;
}

const BASE = "m-0 font-mono wrap-anywhere whitespace-pre-wrap";

/**
 * Pretty-printed JSON with OKLCH syntax colors (`#lib/syntax-highlight`). Each
 * token's color is computed per token, so it travels as `--token-color` for the
 * `text-(--token-color)` class to read. `className` adds utilities to the `<pre>`.
 *
 * The data is model- or tool-controlled, and `JSON.stringify` leaves bidi,
 * zero-width and separator characters raw, so each token's text goes through
 * `escapeInvisibleInCode` after tokenizing: the escape lands inside the string
 * token it belongs to (for a BMP character it is also a valid JSON escape, since
 * `JSON.stringify` already doubled the string's own backslashes; above U+FFFF it
 * is spelled `\u{X}`, which JSON does not accept), and the text stays a React
 * text node.
 */
export function HighlightedJson({
  data,
  className,
}: {
  readonly data: unknown;
  readonly className?: string;
}): React.ReactElement {
  const tokens = keyByOffset(tokenizeJson(JSON.stringify(data, null, 2) ?? "undefined"));
  return (
    <pre className={className ? `${BASE} ${className}` : BASE}>
      {tokens.map((token) => (
        <span
          key={token.key}
          className="text-(--token-color)"
          style={{ "--token-color": token.color } as CSSProperties}
        >
          {escapeInvisibleInCode(token.value)}
        </span>
      ))}
    </pre>
  );
}
