import { Pill, type PillTone } from "#components/ui/Pill";
import type { ShipContextState } from "#hooks/useShip";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import {
  emptyRecordMessage,
  renderTruncationNote,
  resultLabel,
  turnStatusLabel,
} from "#lib/ship-causal";
import type { CausalTurn, ShipContext } from "#store/types";

const MONO_ROW_CLASS =
  "flex items-center gap-1.5 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[0.75rem] text-fg";
const CAUSAL_MUTED_CLASS = "font-body text-[0.75rem] text-fg-dim italic";
const CAUSAL_TABLE_WRAP_CLASS =
  "scroll-area max-h-[220px] overflow-y-auto rounded-md border border-surface-2";
const CAUSAL_TABLE_CLASS = "w-full border-collapse font-mono text-[0.6875rem]";
const CAUSAL_HEAD_CELL_CLASS =
  "sticky top-0 border-surface-2 border-b bg-void px-2.5 py-1.5 text-left font-display text-(length:--text-md) font-semibold tracking-[-0.01em] text-fg-dim";
const CAUSAL_CELL_CLASS =
  "overflow-hidden text-ellipsis whitespace-nowrap border-[oklch(0.11_0.02_220)] border-b px-2.5 py-[5px] text-fg";

function resultTone(ok: boolean | null): PillTone {
  if (ok === true) return "success";
  if (ok === false) return "danger";
  return "neutral";
}

interface CausalTableRow {
  readonly key: string;
  readonly turnLabel: string;
  readonly name: string;
  readonly target: string;
  readonly ok: boolean | null;
}

/** Every tool call across every turn, one row per call — the same shape as `renderCausalRecordSection`'s markdown table. */
function causalTableRows(turns: readonly CausalTurn[]): CausalTableRow[] {
  return turns.flatMap((turn, turnIndex) => {
    const turnLabel = `${turnIndex + 1} (${turnStatusLabel(turn)})`;
    return turn.toolCalls.map((call, callIndex) => ({
      key: `${turn.turnId}-${callIndex}`,
      turnLabel,
      name: call.name,
      target: call.target ?? "—",
      ok: call.ok,
    }));
  });
}

interface CausalRecordProps {
  readonly context: ShipContext | null;
  readonly contextState: ShipContextState;
  readonly onRetry: () => void;
  /** The class of what it says in words. */
  readonly said?: string;
}

/**
 * The deterministic, code-generated Causal Record: seq range, turn
 * count, and a tool-call table (turn, tool, target, result) read
 * directly off `ShipContext` — no free text rendered here, matching
 * `#lib/ship-causal`'s `renderCausalRecordSection` (the markdown
 * counterpart that actually ships in the PR body — both share
 * `emptyRecordMessage`/`renderTruncationNote` so the two never drift on
 * wording). Loading, a failed load (with a retry) and a genuinely empty
 * range each render their own message, so "no rows" never leaves a user
 * wondering whether the record is still coming, could not be read, or
 * holds nothing. A genuinely empty range further distinguishes "this
 * worker did nothing" from "this worker's activity used the webview chat
 * path, invisible to this query" (`emptyRecordMessage`).
 */
export function CausalRecord({
  context,
  contextState,
  onRetry,
  said = CAUSAL_MUTED_CLASS,
}: CausalRecordProps): React.ReactElement {
  if (contextState === "failed") {
    return (
      <div className="flex items-center gap-2">
        <span role="alert" className={said}>
          Causal Record Could Not Be Loaded.
        </span>
        <Pill interactive tone="neutral" size="sm" onClick={onRetry}>
          Retry
        </Pill>
      </div>
    );
  }

  if (context == null) {
    return (
      <span role="status" className={said}>
        Loading Causal Record…
      </span>
    );
  }

  if (context.turns.length === 0) {
    return <span className={said}>{emptyRecordMessage(context)}</span>;
  }

  const rows = causalTableRows(context.turns);
  const truncationNote = renderTruncationNote(context);

  return (
    <>
      <div className={MONO_ROW_CLASS}>
        <span>
          {context.seqFrom}..{context.seqTo},
        </span>
        <span>{pluralize("Turn", context.turns.length)}</span>
      </div>
      {truncationNote != null && <span className={said}>{truncationNote}</span>}
      {rows.length > 0 && (
        <section
          aria-label="Causal Record Tool Calls"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable so it can be scrolled without a mouse (WCAG 2.1.1).
          tabIndex={0}
          className={CAUSAL_TABLE_WRAP_CLASS}
        >
          <table className={CAUSAL_TABLE_CLASS}>
            <thead>
              <tr>
                <th className={CAUSAL_HEAD_CELL_CLASS}>Turn</th>
                <th className={CAUSAL_HEAD_CELL_CLASS}>Tool</th>
                <th className={CAUSAL_HEAD_CELL_CLASS}>Target</th>
                <th className={CAUSAL_HEAD_CELL_CLASS}>Result</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td className={`${CAUSAL_CELL_CLASS} max-w-[220px]`}>{row.turnLabel}</td>
                  <td className={`${CAUSAL_CELL_CLASS} max-w-[220px]`}>
                    {escapeForDisplay(row.name)}
                  </td>
                  <td
                    className={`${CAUSAL_CELL_CLASS} max-w-[260px]`}
                    title={escapeForDisplay(row.target)}
                  >
                    {escapeForDisplay(row.target)}
                  </td>
                  <td className={`${CAUSAL_CELL_CLASS} max-w-[220px]`}>
                    <Pill tone={resultTone(row.ok)} size="sm">
                      {resultLabel(row.ok)}
                    </Pill>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}
