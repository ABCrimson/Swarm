import { useState } from "react";
import { Markdown } from "#components/thread/Markdown";
import { Output } from "#components/thread/Output";
import { Prose } from "#components/thread/Prose";
import { pluralize } from "#lib/format";
import { clockSeconds } from "#lib/recorder/clock";
import { count, fields, text } from "#lib/recorder/payload";
import { isStoppedRunning, type PermissionRequest } from "#lib/recorder/recording";
import { exactOf, plain } from "#lib/thread/ask";
import { holdLine } from "#lib/thread/hold";
import type { RowMark } from "#lib/thread/spine";
import { begin, own, wordsOf } from "#lib/thread/step-words";
import type { TurnItem } from "#lib/thread/turns";
import { endedWords, took } from "#lib/thread/words";

/** The text of `content`; anything but text as JSON, so that no part of it is dropped. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  // A command of Codex's comes back whole, with what it printed in it.
  const printed = own(content, "aggregatedOutput");
  if (typeof printed === "string" || printed === null) return printed ?? "";
  if (Array.isArray(content)) {
    const parts = content.map((part) => text(fields(part).text));
    if (parts.every((part) => part !== null)) return parts.join("\n");
  }
  // A patch of Codex's comes back with the changes that stand above it.
  const { changes, ...rest } = fields(content);
  return JSON.stringify(Array.isArray(changes) ? rest : content, null, 2) ?? "";
}

const given = (input: unknown, tool: string): string =>
  exactOf(typeof input === "object" && input !== null ? { ...input } : { input }, tool)
    .lines.map(plain)
    .join("\n");

/** Under a result of which the log's page brought only the beginning (`TOOL_RESULT_CAP` in `log.rs`). */
const ONLY_FIRST = "Only The First 32 KB Are Here";

/**
 * Puts that sentence, which stands in `said`, behind what is copied when the selection ends where
 * the result does: whoever pastes it would take it for the whole. A selection that ends sooner is
 * a part by choice, and one that goes on has the sentence in it.
 */
function sayInCopies(said: HTMLElement | null): (() => void) | undefined {
  if (said === null) return undefined;
  const onCopy = (event: ClipboardEvent): void => {
    const selection = getSelection();
    // What is copied out of a field is no part of the page's selection.
    const inField = event.target instanceof Element && event.target.closest("input, textarea");
    if (inField || selection === null || selection.isCollapsed) return;
    const { endContainer, endOffset } = selection.getRangeAt(0);
    const rest = document.createRange();
    rest.selectNodeContents(said);
    rest.setStart(endContainer, endOffset);
    if (rest.toString().trim() !== ONLY_FIRST) return;
    event.clipboardData?.setData(
      "text/plain",
      `${selection.toString().trimEnd()}\n\n${ONLY_FIRST}`,
    );
    event.preventDefault();
  };
  document.addEventListener("copy", onCopy);
  return () => document.removeEventListener("copy", onCopy);
}

/** Of a call in a turn or a thread that is over: nothing says how far it came. */
const NO_RESULT = "No Result Recorded";

/**
 * What was run and what came back. The result is read from the log here, and not before. What the
 * step's own line says is not said again: a narrow one leaves the time to this.
 */
function CallDetail({
  item,
  live,
}: {
  readonly item: Extract<TurnItem, { kind: "step" }>;
  readonly live: boolean;
}) {
  const { call } = item;
  const result = item.result();
  const back = call.end === null ? null : resultText(result).replace(/\n$/, "");
  const exit = count(fields(result).exitCode);
  return (
    <>
      <Output name="What Was Run" value={given(call.input, call.name)} />
      {back !== null && back !== "" ? (
        <Output name="What Came Back" value={back} />
      ) : back !== null ? (
        <p className="said">No Output</p>
      ) : (
        live && <p className="said">No Output Recorded Yet</p>
      )}
      {item.cut() && (
        <p ref={sayInCopies} className="said">
          {ONLY_FIRST}
        </p>
      )}
      {exit !== null && exit !== 0 && <p className="said">{`Exit Code ${exit}`}</p>}
      <p className="said when">{clockSeconds(call.at)}</p>
    </>
  );
}

/** What was asked for, and who or what ended the question. */
function AskDetail({
  request,
  provider,
}: {
  readonly request: PermissionRequest;
  readonly provider: string | null;
}): React.ReactElement {
  const words = endedWords(request, provider);
  return (
    <>
      <Output name="What Was Asked For" value={given(request.input, request.tool)} />
      {words !== null && (
        <p className="said" dir="auto">
          {words}
        </p>
      )}
    </>
  );
}

function Detail({
  item,
  live,
  provider,
}: {
  readonly item: TurnItem;
  readonly live: boolean;
  readonly provider: string | null;
}): React.ReactElement {
  switch (item.kind) {
    case "step":
      return <CallDetail item={item} live={live} />;
    case "ask":
      return <AskDetail request={item.request} provider={provider} />;
    case "refused":
      return <Prose text={item.reason ?? "The Provider Gave No Reason"} />;
    case "block":
      return (
        <Output name="What Was Recorded" value={JSON.stringify(item.content, null, 2) ?? ""} />
      );
    case "model": {
      const { from, to, once, reason } = item;
      const change = { from, to, scope: once ? "turn" : "session", reason };
      return <Output name="What Was Recorded" value={JSON.stringify(change, null, 2)} />;
    }
    default:
      return <Markdown text={item.text} />;
  }
}

/**
 * One step on one line, which opens to all of it. `item` is never a `say`: that
 * kind shares its member with `think`, so the type cannot leave it out.
 */
export function StepRow({
  item,
  mark,
  root,
  provider = null,
  live = false,
  next = false,
  wasOpen = false,
  onOpen,
}: {
  readonly item: TurnItem;
  /** What it shows of the record beside it. */
  readonly mark?: RowMark;
  /** The worktree that paths are shown from. */
  readonly root: string | null;
  /** What runs its thread. */
  readonly provider?: string | null;
  /** Whether its turn runs, so that a call that began and has no result still does. */
  readonly live?: boolean;
  /** Whether it is a question that waits behind the one that is asked. */
  readonly next?: boolean;
  /** Whether it was open where it stood before: a step moves into its turn's fold. */
  readonly wasOpen?: boolean;
  readonly onOpen?: (seq: number, open: boolean) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(wasOpen);
  const { kind, seq, at } = item;
  const { verb, target, code: isCode, note, more = 0 } = wordsOf(item, root, live, next);
  // One that is not known to have run is not said to have failed, or to have taken time.
  const call = kind === "step" && item.ran === true ? item.call : null;
  const failed = kind === "step" && call?.failed === true;
  const lost = kind === "step" && item.ran !== false && item.call.end === null && !live;
  const rest = more > 0 && <span className="rest">{pluralize("More Line", more)}</span>;
  const lasted = call === null || call.end === null ? 0 : call.end - call.at;
  return (
    <div
      {...mark}
      className="step"
      data-seq={seq}
      data-kind={kind}
      data-open={open ? "" : undefined}
    >
      <button
        type="button"
        className="step-line"
        aria-expanded={open}
        onClick={({ currentTarget }) => {
          holdLine(currentTarget);
          setOpen(!open);
          onOpen?.(seq, !open);
        }}
      >
        <span className="verb">{verb}</span>
        <span className="what">
          <span className="target" dir={isCode ? "ltr" : "auto"}>
            {isCode ? <code>{begin(target)}</code> : begin(target)}
          </span>
          {kind === "ask" && rest}
          {note !== null && note !== "" && (
            <span className="note" dir="auto">
              {begin(note)}
            </span>
          )}
          {kind !== "ask" && rest}
          {failed && (
            <span className="failed">{isStoppedRunning(item.result()) ? "Stopped" : "Failed"}</span>
          )}
          {lost && <span className="lost">{NO_RESULT}</span>}
        </span>
        <time dateTime={new Date(at).toISOString()}>{clockSeconds(at)}</time>
        {lasted >= 1000 && <span className="lasted">{took(lasted)}</span>}
      </button>
      {open && (
        <div className="detail">
          <Detail item={item} live={live} provider={provider} />
        </div>
      )}
    </div>
  );
}
