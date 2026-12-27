import { useAtom } from "jotai";
import { useState } from "react";
import { Menu, type MenuEntry } from "#components/ui/Menu";
import type { Threads } from "#hooks/useThreads";
import { type ColorTheme, colorThemeAtom } from "#store/color-theme";
import { useLostAt } from "#store/link";
import { type Frame, frameAtom } from "#store/places";

/** Why messages wait although nobody works on them; null while there is room for another turn. */
function slotsLine({ slots, rows }: Pick<Threads, "slots" | "rows">): string | null {
  if (slots === null) return null;
  const kinds = [...rows.values()].map(({ status }) => status.kind);
  const asking = kinds.filter((kind) => kind === "needs_you").length;
  // The server counts at its own time, and the rows are of now.
  const running = kinds.filter((kind) => kind === "working" || kind === "waiting").length + asking;
  if (running < slots.limit || !kinds.includes("queued")) return null;
  const all = `All ${slots.limit} Turns In Use`;
  return asking === 0 ? all : `${all}, ${asking} Wait${asking === 1 ? "s" : ""} For You`;
}

/** The way back to the classic view, and how the list is drawn. */
export function RailFoot({
  threads,
  onClassic,
}: {
  readonly threads: Pick<Threads, "slots" | "rows">;
  readonly onClassic: () => void;
}): React.ReactElement {
  const [frame, setFrame] = useAtom(frameAtom);
  const [theme, setTheme] = useAtom(colorThemeAtom);
  const [source, setSource] = useState<HTMLElement | null>(null);
  // Only the server counts them.
  const isAway = useLostAt() !== null;
  const slots = isAway ? null : slotsLine(threads);
  const part = (label: string, name: keyof Frame): MenuEntry => ({
    label,
    checked: frame[name],
    run: () => setFrame({ ...frame, [name]: !frame[name] }),
  });
  const wears = (label: string, value: ColorTheme): MenuEntry => ({
    label,
    checked: theme === value,
    run: () => setTheme(value),
  });
  return (
    <>
      {slots !== null && <p className="rail-slots">{slots}</p>}
      <div className="rail-foot">
        <button type="button" className="rail-link" onClick={onClassic}>
          Classic View
        </button>
        <button
          type="button"
          className="rail-link"
          aria-haspopup="menu"
          aria-expanded={source !== null}
          onClick={({ currentTarget }) => setSource(currentTarget)}
        >
          View
        </button>
        {source !== null && (
          <Menu
            label="View"
            source={source}
            onClose={() => setSource(null)}
            groups={[
              [part("Two Lines For Each Thread", "dense"), part("Group By Project", "byProject")],
              [
                wears("Theme Of The System", "system"),
                wears("Dark Theme", "dark"),
                wears("Light Theme", "light"),
              ],
            ]}
          />
        )}
      </div>
    </>
  );
}
