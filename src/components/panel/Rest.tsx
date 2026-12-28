import { useState } from "react";
import { NUMBER } from "#components/panel/Counts";
import { Lack } from "#components/panel/Lack";
import { useLostAt } from "#store/link";

/** The most rows that are drawn at once, and with each press. */
const ROWS = 200;

/** How many rows are drawn of `length`, and the way to more of them. */
export function useRows(length: number): readonly [rows: number, more: React.ReactElement | null] {
  const [rows, setRows] = useState(ROWS);
  const more = Math.min(ROWS, length - rows);
  if (more <= 0) return [rows, null];
  return [
    rows,
    <button key="more" type="button" className="more" onClick={() => setRows(rows + ROWS)}>
      {`${NUMBER.format(more)} More`}
    </button>,
  ];
}

/** The way to the turns before the first that is here. */
export interface Earlier {
  readonly busy: boolean;
  readonly onPress: () => void;
}

/** What is said of a list that is made of a part of the log. `earlier`: null where there are none, or none can be read. */
export function OnlyPart({
  isEmpty,
  earlier,
}: {
  readonly isEmpty: boolean;
  readonly earlier: Earlier | null;
}): React.ReactElement {
  const isAway = useLostAt() !== null;
  return (
    <Lack
      words={
        isEmpty
          ? "None In The Part Of The Log That Is Loaded"
          : "Counted In The Part Of The Log That Is Loaded."
      }
      press={isAway ? null : earlier && { label: "Load Earlier Turns", ...earlier }}
    />
  );
}
