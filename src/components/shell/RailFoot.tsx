import { isTauri } from "@tauri-apps/api/core";
import { useAtom, useAtomValue } from "jotai";
import { useState } from "react";
import { Menu, type MenuEntry } from "#components/ui/Menu";
import type { Threads } from "#hooks/useThreads";
import { formatBinding } from "#lib/keybindings";
import { isBrowsers, SETTINGS_KEY } from "#lib/thread/keys";
import { VIEWS } from "#lib/thread/views";
import { type ColorTheme, colorThemeAtom } from "#store/color-theme";
import { useLostAt } from "#store/link";
import { frameAtom, type ViewId } from "#store/places";
import { keybindingsAtom } from "#store/ui";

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

/** What a person comes for once a day. Settings stands apart, under a line. */
const DAILY = ["swarm", "recorder", "diagnostics", "sessions", "tools", "workspace"] as const;

/** The key of Settings as the menu shows it; none where a browser or another shortcut has it. */
function useSettingsHint(): string | undefined {
  const bindings = useAtomValue(keybindingsAtom);
  const mac = navigator.userAgent.includes("Mac");
  const taken = isBrowsers(SETTINGS_KEY, { desktop: isTauri(), mac });
  return taken || Object.values(bindings).includes(SETTINGS_KEY)
    ? undefined
    : formatBinding(SETTINGS_KEY);
}

/** The ways to the pages and to the classic view, and how the list is drawn. */
export function RailFoot({
  threads,
  view,
  onView,
  onClassic,
}: {
  readonly threads: Pick<Threads, "slots" | "rows">;
  /** The page that is open beside the list; null while none is. */
  readonly view: ViewId | null;
  readonly onView: (view: ViewId) => void;
  readonly onClassic: () => void;
}): React.ReactElement {
  const [frame, setFrame] = useAtom(frameAtom);
  const [theme, setTheme] = useAtom(colorThemeAtom);
  const [source, setSource] = useState<HTMLElement | null>(null);
  const [pages, setPages] = useState<HTMLElement | null>(null);
  const settingsHint = useSettingsHint();
  // Only the server counts them.
  const isAway = useLostAt() !== null;
  const slots = isAway ? null : slotsLine(threads);
  const page = (id: ViewId): MenuEntry => ({
    label: VIEWS[id].title,
    hint: id === "settings" ? settingsHint : undefined,
    run: () => onView(id),
  });
  const part = (label: string, name: "dense" | "byProject"): MenuEntry => ({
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
        <button
          type="button"
          className="rail-link"
          aria-haspopup="menu"
          aria-expanded={pages !== null}
          aria-current={view === null ? undefined : "page"}
          onClick={({ currentTarget }) => setPages(currentTarget)}
        >
          Pages
        </button>
        {pages !== null && (
          <Menu
            label="Pages"
            source={pages}
            onClose={() => setPages(null)}
            groups={[DAILY.map(page), [page("settings")]]}
          />
        )}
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
