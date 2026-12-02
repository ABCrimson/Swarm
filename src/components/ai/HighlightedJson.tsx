import { type PaintToken, paintSpelled } from "#components/ui/CodeText";
import { type SpelledText, spellInvisibleInCode } from "#lib/display-escape";
import { tokenizeJson } from "#lib/syntax-highlight";

type SpelledRun = SpelledText["runs"][number];

/**
 * `json` cut into tokens, each token's text spelled by `spellInvisibleInCode`
 * on its own: the spelled text, the runs in it (offsets into the whole text),
 * and the spelled tokens with their colours, for `paintSpelled`.
 */
function spellTokens(json: string): {
  readonly spelled: SpelledText;
  readonly tokens: readonly PaintToken[];
} {
  let text = "";
  const runs: SpelledRun[] = [];
  const tokens: PaintToken[] = [];
  for (const token of tokenizeJson(json)) {
    const spelled = spellInvisibleInCode(token.value);
    for (const run of spelled.runs) {
      runs.push({ ...run, start: text.length + run.start, end: text.length + run.end });
    }
    tokens.push({ value: spelled.text, color: token.color });
    text += spelled.text;
  }
  return { spelled: { text, runs }, tokens };
}

const BASE = "m-0 font-mono wrap-anywhere whitespace-pre-wrap";

/**
 * Pretty-printed JSON with OKLCH syntax colors (`#lib/syntax-highlight`). Each
 * token's color is computed per token, so it travels as `--token-color` for the
 * `text-(--token-color)` class to read. `className` adds utilities to the `<pre>`.
 *
 * The data is model- or tool-controlled, and `JSON.stringify` leaves bidi,
 * zero-width and separator characters raw, so each token's text goes through
 * `spellInvisibleInCode` after tokenizing: the escape lands inside the string
 * token it belongs to (for a BMP character it is also a valid JSON escape, since
 * `JSON.stringify` already doubled the string's own backslashes; above U+FFFF it
 * is spelled `\u{X}`, which JSON does not accept). `paintSpelled` draws each
 * spelled character, up to `MAX_MARKED_RUNS` across the whole document, as a
 * marked escape beside the token's coloured pieces, never inside them, so a
 * string stays its colour on both sides of the mark; any after that stay
 * spelled, unmarked, in their token's colour. The text stays React text nodes.
 */
export function HighlightedJson({
  data,
  className,
}: {
  readonly data: unknown;
  readonly className?: string;
}): React.ReactElement {
  const { spelled, tokens } = spellTokens(JSON.stringify(data, null, 2) ?? "undefined");
  return (
    <pre className={className ? `${BASE} ${className}` : BASE}>{paintSpelled(spelled, tokens)}</pre>
  );
}
