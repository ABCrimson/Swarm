import { Fragment, useState } from "react";
import { Markdown } from "#components/thread/Markdown";
import { StepRow } from "#components/thread/StepRow";
import { clock, day as dayOf, elapsed } from "#lib/recorder/clock";
import { drawnAhead } from "#lib/thread/ahead";
import { type PageOf, paged } from "#lib/thread/pages";
import { rowMark, type SpineMark } from "#lib/thread/spine";
import type { TurnItem } from "#lib/thread/turns";

/** Nothing recorded for longer than this is worth a line. */
const QUIET_AFTER_MS = 5 * 60_000;

/** How long nothing was recorded, where that was long. */
export function Quiet({ from, to }: { readonly from: number; readonly to: number }) {
  if (to - from <= QUIET_AFTER_MS) return null;
  return <p className="hush">{`${elapsed(to - from)} Of Quiet`}</p>;
}

/** Where the part begins that came since the thread was last left, at `at`. `of`: when its first event was. */
export function NewSince({
  at,
  of,
}: {
  readonly at: number;
  readonly of: number;
}): React.ReactElement {
  // A time alone would be read as one of the day on which it stands.
  const when = dayOf(at) === dayOf(of) ? clock(at) : `${dayOf(at)}, ${clock(at)}`;
  return <p className="new-since">{`New Since ${when}`}</p>;
}

/** What the agent said, where words of it may be missing, and that it was stopped in the middle of it. */
export function Says({
  item,
  ended,
}: {
  readonly item: Extract<TurnItem, { kind: "say" | "think" }>;
  /** Whether nothing completes it any more. */
  readonly ended: boolean;
}): React.ReactElement {
  const { text, breaks = [] } = item;
  return (
    <>
      {breaks[0] !== 0 && <Markdown text={text.slice(0, breaks[0])} />}
      {breaks.map((from, i) => (
        <Fragment key={from}>
          {i < breaks.length - 1 ? (
            // On a line that comes and goes the last place says it for all of them.
            <p className="said">
              <span aria-hidden="true">… </span>
              <span className="sr-only">Words May Be Missing Here.</span>
            </p>
          ) : (
            <p className="said">
              Words May Be Missing Here.{!ended && " The Whole Text Comes When This Part Is Done."}
            </p>
          )}
          <Markdown text={text.slice(from, breaks[i + 1])} />
        </Fragment>
      ))}
      {item.cut === true && <p className="said">Cut Off Here</p>}
    </>
  );
}

/** One row of what a turn did, with all that the turn says of it, each part a plain value or an object that stays the same (`paged`). */
export interface Step {
  readonly item: TurnItem;
  /** Text keeps its key from its first letter to the recording, though its seq changes on the way. */
  readonly key: string;
  /** When everything before it was over. */
  readonly after: number;
  readonly mark: SpineMark | null;
  /** Whether a question waited while it was done. */
  readonly stood: boolean;
  readonly isPicked: boolean;
  /** When the thread was last left, on the row with which the unseen part begins; else null. */
  readonly since: number | null;
  /** Whether it is a question that waits behind the one that is asked. */
  readonly isNext: boolean;
  /** Whether it was open where it stood before. */
  readonly wasOpen: boolean;
}

interface Common {
  readonly root: string | null;
  readonly provider: string | null;
  /** Whether some of what the turn did may not be loaded. */
  readonly partial: boolean;
  readonly seen: number | null;
  /** Whether what began and has no result still runs. */
  readonly runs: boolean;
  readonly ended: boolean;
  readonly onOpen: (seq: number, open: boolean) => void;
}

/** Rows that follow each other. The key makes them a node of React's own, at which it turns back when nothing changed. */
function StepPage({
  page,
  root,
  provider,
  partial,
  seen,
  runs,
  ended,
  onOpen,
}: Common & { readonly page: PageOf<Step> }): React.ReactElement {
  return (
    <Fragment key="page">
      {page.map(({ item, key, after, mark, stood, isPicked, since, isNext, wasOpen }) => {
        const marked = rowMark(mark, seen, stood, isPicked);
        return (
          <Fragment key={key}>
            {!partial && <Quiet from={after} to={item.at} />}
            {since !== null && <NewSince at={since} of={item.at} />}
            {item.kind === "say" ? (
              <div {...marked} className="says" data-seq={item.seq} data-kind="say">
                <Says item={item} ended={ended} />
              </div>
            ) : (
              <StepRow
                item={item}
                mark={marked}
                root={root}
                provider={provider}
                live={runs}
                next={isNext}
                wasOpen={wasOpen}
                onOpen={onOpen}
              />
            )}
          </Fragment>
        );
      })}
    </Fragment>
  );
}

/** Rows that stand in the transcript: few, and each may move into the fold with the next event. */
export function StandingSteps({
  steps,
  ...common
}: Common & { readonly steps: readonly Step[] }): React.ReactElement {
  return <StepPage {...common} page={steps} />;
}

/** The rows of one page: a screen or two of them. */
const PAGE_STEPS = 40;
/** The height of a page that was never drawn: a step is one line, and words are mostly one with room around it. */
const STEP_LINES = 1;
const SAID_LINES = 1.3;

/**
 * The rows behind a fold, in pages: an event is a render of the page it belongs
 * to, and what is far off the screen is not laid out (shell.css). A page says which
 * events it holds, so that nobody has to look for a row in it (`placesIn`).
 */
export function FoldedSteps({
  steps,
  ...common
}: Common & { readonly steps: readonly Step[] }): React.ReactElement {
  const [known, setKnown] = useState<{
    readonly steps: readonly Step[];
    readonly pages: readonly PageOf<Step>[];
  }>({ steps: [], pages: [] });
  const current =
    known.steps === steps
      ? known
      : { steps, pages: paged(steps, PAGE_STEPS, ({ key }) => key, known.pages) };
  if (current !== known) setKnown(current);
  const { pages } = current;
  return (
    <>
      {pages.map((page) => {
        const lines = page.reduce(
          (sum, { item }) => sum + (item.kind === "say" ? SAID_LINES : STEP_LINES),
          0,
        );
        return (
          <div
            key={page[0]?.key}
            ref={drawnAhead}
            className="steps"
            data-from={page[0]?.item.seq}
            data-to={page.at(-1)?.item.seq}
            // The line back to the message is drawn to it, also while it is off the screen.
            data-picks={page.some(({ isPicked }) => isPicked) ? "" : undefined}
            style={{ "--steps": lines }}
          >
            <StepPage {...common} page={page} />
          </div>
        );
      })}
    </>
  );
}
