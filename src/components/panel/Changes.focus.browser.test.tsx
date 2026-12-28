// Where the focus is after a press, by the mouse and by a key, in Chromium and WebKit: each button of
// the Changes tab with what it really sets going. The real tab and the real `useShip` stand in a tile
// beside a list of threads that takes any focus that is nowhere.

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/spine.css";
import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Changes } from "#components/panel/Changes";
import type { Changes as ThreadChanges } from "#hooks/useChanges";
import { gitPush, gitStageCommit, hasCapability, ShipCommandError, shipContext } from "#lib/tauri";
import { turnsOf } from "#lib/thread/turns";
import { RpcConnectionLostError } from "#lib/transport";
import type { StagingMode } from "#store/types";
import {
  at,
  CLEAN,
  COMPARE_URL,
  ID,
  listOf,
  makeContext,
  PUSH_REJECTED,
  rejected,
  shippedAs,
  TIDES,
} from "#test/ship-fixture";
import { THREADS, threadRecording } from "#test/threads-fixture";

vi.mock(import("#lib/event-bus"), () => ({ onEvent: () => () => {} }));
vi.mock(import("#lib/tauri"), { spy: true });
vi.mock(import("sonner"), { spy: true });

type Props = React.ComponentProps<typeof Changes>;
type Over = Partial<Omit<Props, "changes">> & { readonly changes?: Partial<ThreadChanges> };

const SHA = "0123456789abcdef";
const PATCH = { text: "@@ -1 +1 @@\n-a\n+b\n", truncated: false };
const recording = threadRecording();
const turn =
  turnsOf(recording, THREADS.harmonics.id, null).find(({ files }) => files.length > 0) ?? null;

let root: Root;
let host: HTMLElement;
let cases = 0;
let state: Over;

function Rail(): React.ReactElement {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // As the rail does: WebKit scrolls to what has the focus by then, also to who took it from here since.
    if (document.activeElement === document.body) ref.current?.focus({ preventScroll: true });
  });
  return (
    <nav className="rail">
      <button ref={ref} type="button">
        A Thread
      </button>
    </nav>
  );
}

/** Draws the tab as it is and `over`, in which what a button asks for is answered by the case. */
function show(over: Over = {}): void {
  state = { ...state, ...over, changes: { ...state.changes, ...over.changes } };
  const { changes, ...rest } = state;
  const id = `${ID}-${cases}`;
  flushSync(() => {
    root.render(
      <>
        <Rail />
        <main data-tile={id} tabIndex={-1} style={{ position: "relative" }}>
          <textarea aria-label="Message" />
          <aside
            className="panel"
            style={{ display: "flex", height: 640, width: 420, position: "static" }}
          >
            <button type="button" role="tab" aria-selected>
              Changes
            </button>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: as in Panel.tsx, where a scroller must take the focus */}
            <div className="panel-body" role="tabpanel" tabIndex={0}>
              <Changes
                thread={{ ...TIDES, id }}
                changes={{ ...at("s1"), ...changes }}
                recording={recording}
                isPart={false}
                wide={false}
                onStep={() => {}}
                stand={{ kind: "none" }}
                lack={null}
                onReadLog={() => {}}
                busy={null}
                onDraft={() => {}}
                toShip={false}
                onShip={() => {}}
                toFile={null}
                onFile={() => {}}
                turn={null}
                selected={null}
                {...rest}
              />
            </div>
          </aside>
        </main>
      </>,
    );
  });
}

const settle = async (): Promise<void> => {
  for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame);
};
/** What has the focus, in words that a failure can show. */
function focused(): string {
  const now = document.activeElement;
  if (now === null || now === document.body) return "the body";
  if (now.closest(".rail") !== null) return "the list of threads";
  if (now.matches(":disabled")) return "a button that is held";
  const words = (now.getAttribute("aria-label") ?? now.textContent ?? "").slice(0, 40);
  if (now.matches(".panel-body")) return "the tab's body";
  return now.closest(".panel") === null ? `outside: ${words}` : words;
}
const IN_PANEL = expect.not.stringMatching(
  /^(?:the body|the list of threads|a button that|outside)/,
);

/** A reading that has begun, and one that has ended. */
const reads = (over: Partial<ThreadChanges> = {}): void => {
  show({ changes: { reading: true, seal: null } });
  setTimeout(() => show({ changes: { reading: false, seal: "s1", ...over } }), 60);
};
const lostCommit = (): void => {
  vi.mocked(gitStageCommit).mockRejectedValue(new RpcConnectionLostError("git_stage_commit"));
};
const never = new Promise<never>(() => {});
const main = page.getByRole("button", { name: /^(?:Commit|Push) / });
const armed = () => expect.element(main).toHaveAttribute("aria-disabled", "false");
const press = (name: string) => page.getByRole("button", { name, exact: true });

/** A button, the state in which it stands there, what a press on it does, and where the focus is then. */
interface Row {
  readonly is: string;
  readonly from: () => Over;
  /** What has to happen before it stands there. */
  readonly first?: () => Promise<void>;
  readonly button: ReturnType<typeof page.getByRole>;
  /** By a key; the mouse leaves the focus on the tab's body in WebKit, whose buttons take none. */
  readonly to: string | RegExp;
}

const file = page.getByRole("button", { name: /^fit\.py/ });
const ROWS: readonly Row[] = [
  {
    is: "a ship",
    from: () => ({}),
    first: armed,
    button: main,
    to: "Staging 1 File",
  },
  {
    is: "Read Again, of a ship of which nobody hears",
    from: () => ({}),
    first: async () => {
      lostCommit();
      await armed();
      await userEvent.click(main);
      await expect.element(press("Read Again")).toBeVisible();
    },
    button: press("Read Again"),
    to: "Ready To Ship",
  },
  {
    is: "Read The Log Again",
    from: () => ({
      lack: "failed",
      onReadLog: () => {
        show({ lack: "reading" });
        setTimeout(() => show({ lack: null }), 60);
      },
    }),
    button: press("Read The Log Again"),
    to: "Ready To Ship",
  },
  {
    is: "Load Earlier Turns",
    from: () => ({ lack: "short", onReadLog: () => show({ lack: "reading" }) }),
    button: press("Load Earlier Turns"),
    to: "Ready To Ship",
  },
  {
    is: "Read Again, over the button that sends",
    from: () => ({ changes: { preflightError: PUSH_REJECTED, read: async () => reads() } }),
    button: press("Read Again"),
    to: "Ready To Ship",
  },
  {
    is: "Read Again, where nothing could be read to ship by",
    from: () => ({
      changes: {
        preflight: null,
        preflightError: PUSH_REJECTED,
        read: async () => reads({ preflight: at("s1").preflight, preflightError: null }),
      },
    }),
    button: press("Read Again"),
    to: "Ready To Ship",
  },
  {
    is: "Read Again, in a notice that goes with it",
    from: () => ({
      stand: rejected(null),
      changes: {
        ...at("s1", { unstaged: [], ahead: 1, unpushed: [{ ...CLEAN, sha: "c0ffee" }] }),
        read: async () => reads({ preflight: at("s1").preflight }),
      },
    }),
    button: press("Read Again"),
    to: /Ready To Ship|Read Again/,
  },
  {
    is: "Read Again, for the list",
    from: () => ({
      changes: {
        list: null,
        error: "Git Timed Out",
        read: async () => reads({ list: listOf("fit.py"), error: null }),
      },
    }),
    button: press("Read Again").first(),
    to: "Whole Thread",
  },
  {
    is: "Retry, for the record of the summary",
    from: () => {
      vi.mocked(shipContext).mockRejectedValueOnce(new Error("Database Is Locked"));
      return {};
    },
    first: () => userEvent.click(page.getByText("Summary For The Compare Page")),
    button: press("Retry"),
    to: "Ready To Ship",
  },
  {
    is: "Everything, where nothing is staged",
    from: () => ({
      changes: {
        mode: "staged",
        setMode: (mode: StagingMode) => show({ changes: { mode } }),
      },
    }),
    button: page.getByText("Everything", { exact: true }),
    to: "Ready To Ship",
  },
  {
    is: "This Turn",
    from: () => ({ turn }),
    button: press("This Turn"),
    to: "This Turn",
  },
  {
    is: "a file, opened",
    from: () => ({
      changes: {
        toggle: () =>
          show({
            changes: { open: new Map([["fit.py", { patch: PATCH, error: null, seal: "s1" }]]) },
          }),
      },
    }),
    button: file,
    to: /^fit\.py/,
  },
  {
    is: "Whole Message",
    from: () => ({ changes: at("s1", { unstaged: [], ahead: 1, unpushed: [CLEAN] }) }),
    button: page.getByRole("button", { name: /^Whole Message/ }),
    to: /^Whole Message/,
  },
  {
    is: "Copy Git Output",
    from: () => ({
      stand: rejected(null),
      changes: at("s1", { ahead: 1, unpushed: [{ ...CLEAN, sha: "c0ffee" }] }),
    }),
    button: press("Copy Git Output"),
    to: /Copied/,
  },
  {
    is: "Open Compare Page",
    from: () => ({
      stand: shippedAs({ sha: SHA, url: COMPARE_URL }),
      changes: at("s1", { unstaged: [], headSha: SHA }),
    }),
    button: press("Open Compare Page"),
    to: "Open Compare Page",
  },
  {
    is: "More Ways To Ship",
    from: () => ({}),
    first: armed,
    button: press("More Ways To Ship"),
    to: /^Commit 1 File/,
  },
];

beforeEach(async () => {
  cases += 1;
  state = {};
  document.documentElement.setAttribute("data-shell", "");
  await page.viewport(1280, 800);
  vi.mocked(shipContext).mockImplementation(async (worker) => makeContext(worker));
  vi.mocked(hasCapability).mockReturnValue(true);
  vi.mocked(gitStageCommit).mockReturnValue(never);
  vi.mocked(gitPush).mockReturnValue(never);
  vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  vi.spyOn(window, "open").mockReturnValue(null);
  host = document.createElement("div");
  host.className = "shell";
  host.style.display = "block";
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-shell");
  vi.resetAllMocks();
});

describe("after a press", () => {
  for (const { is, from, first, button, to } of ROWS) {
    it.each(["mouse", "key"])(`the focus stays in the panel: ${is}, by the %s`, async (by) => {
      show(from());
      await first?.();
      await expect.element(button).toBeVisible();
      if (by === "mouse") await userEvent.click(button);
      else {
        const element = button.element();
        const control = element.querySelector("input") ?? element;
        if (control instanceof HTMLElement) control.focus();
        await userEvent.keyboard(control instanceof HTMLInputElement ? " " : "{Enter}");
      }
      // At once, once what it set going has ended, and in between.
      for (const wait of [0, 30, 120]) {
        await new Promise((done) => setTimeout(done, wait));
        await settle();
        expect(focused()).toEqual(IN_PANEL);
      }
      if (by === "key") expect(focused()).toMatch(to);
    });
  }

  const NAMES = Array.from({ length: 24 }, (_, at) => `f${at + 1}.py`);
  const scroller = () => page.getByRole("tabpanel").element();
  const rowOf = (name: string) => page.getByRole("button", { name: new RegExp(`^${name}`) });
  /** Whether a part of the tab is in the sight of its reader. */
  const isSeen = (one: Element): boolean => {
    const [part, view] = [one, scroller()].map((each) => each.getBoundingClientRect());
    if (part === undefined || view === undefined) return false;
    return part.top >= view.top && part.bottom <= view.bottom;
  };
  /** WebKit scrolls to what was focused by a timer of its own. */
  const revealed = () => new Promise((done) => setTimeout(done, 300));
  /** The agent takes this file back. */
  const takes = async (name: string): Promise<void> => {
    show({ changes: { list: listOf(...NAMES.filter((one) => one !== name)) } });
    await settle();
  };

  it("moves nobody who has gone on by the wheel since", async () => {
    show({ changes: { list: listOf(...NAMES) } });
    const row = rowOf("f1.py").element();
    await userEvent.click(row);
    // A press by the mouse gives a button no focus in WebKit.
    if (row instanceof HTMLElement) row.focus();
    await revealed();
    const view = scroller();
    view.scrollTop = view.scrollHeight;
    await settle();
    expect(isSeen(row)).toBe(false);
    await takes("f1.py");
    expect(focused()).toEqual(IN_PANEL);
    expect(view.scrollTop).toBeGreaterThan(0);
    expect(view.scrollTop + view.clientHeight).toBeGreaterThan(view.scrollHeight - 2);
  });

  it("brings the heading to who had the lost control before the eyes", async () => {
    show({ changes: { list: listOf(...NAMES) } });
    const row = rowOf("f20.py").element();
    if (row instanceof HTMLElement) row.focus();
    await revealed();
    expect(scroller().scrollTop).toBeGreaterThan(0);
    await takes("f20.py");
    expect(focused()).toBe("Whole Thread");
    expect(isSeen(document.activeElement ?? document.body)).toBe(true);
  });

  it("brings the heading to who presses by a key what stands out of sight", async () => {
    show({ changes: { list: listOf(...NAMES) } });
    await armed();
    main.element().focus();
    await revealed();
    scroller().scrollTop = 0;
    await settle();
    // Whatever moves answers nothing for a while.
    await armed();
    expect(isSeen(main.element())).toBe(false);
    await userEvent.keyboard("{Enter}");
    await settle();
    expect(focused()).toBe("Staging 1 File");
    expect(isSeen(document.activeElement ?? document.body)).toBe(true);
  });

  it("goes from an entry of the menu to what the ship does", async () => {
    show();
    await armed();
    press("More Ways To Ship").element().focus();
    await userEvent.keyboard("{Enter}");
    // An entry that nobody can have read yet does nothing.
    await new Promise((done) => setTimeout(done, 800));
    await userEvent.keyboard("{Enter}");
    await settle();
    expect(gitStageCommit).toHaveBeenCalledOnce();
    expect(focused()).toBe("Staging 1 File");
  });

  it("goes back to the button from a menu that Escape closes", async () => {
    show();
    await armed();
    press("More Ways To Ship").element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menu")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await settle();
    expect(focused()).toBe("More Ways To Ship");
  });

  it("goes to the heading from a menu whose button is taken away under it", async () => {
    show();
    await armed();
    press("More Ways To Ship").element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menuitem").first()).toHaveFocus();
    show({ busy: "turn" });
    await settle();
    expect(focused()).toBe("Not Ready To Ship");
  });

  it("goes to the notice that a refusal leaves, and leaves alone who went elsewhere", async () => {
    vi.mocked(gitStageCommit).mockRejectedValue(new ShipCommandError(PUSH_REJECTED));
    show();
    await armed();
    main.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("group", { name: "Push Rejected" })).toHaveFocus();
    const box = page.getByRole("textbox", { name: "Message", exact: true });
    box.element().focus();
    show({ busy: "turn" });
    await settle();
    await expect.element(box).toHaveFocus();
  });
});
