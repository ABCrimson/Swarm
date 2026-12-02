import { escapeForDisplay } from "#lib/display-escape";
import { splitLead } from "#lib/ship-lead";

/**
 * A ship lead, a preflight blocker or a failed step's detail, escaped with
 * `escapeForDisplay`, with each backticked run (a command, remote or branch)
 * drawn as `<code>` and its backticks dropped, so no UI string shows a
 * literal backtick pair. Preflight's `code` rule sets JetBrains Mono at 1em
 * with no ground or border, so a run keeps its line's size and colour.
 */
export function ShipLead({ text }: { readonly text: string }): React.ReactElement {
  return (
    <>
      {splitLead(escapeForDisplay(text)).map((part) =>
        part.code ? <code key={part.at}>{part.text}</code> : part.text,
      )}
    </>
  );
}
