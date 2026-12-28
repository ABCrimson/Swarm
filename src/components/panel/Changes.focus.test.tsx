// Where the focus is when the control that has it is taken away: every control of the Changes tab, in
// every state of its list and in every face of its foot, against every other one of them.
import "#test/top-layer-shim";
import { cleanup, render } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Changes } from "#components/panel/Changes";
import type { Changes as ThreadChanges } from "#hooks/useChanges";
import type { ShipStand } from "#lib/thread/ship";
import { turnsOf } from "#lib/thread/turns";
import { useOwnShips } from "#store/own-ships";
import type { ShipPreflight } from "#store/types";
import {
  at,
  awaiting,
  CLEAN,
  COMPARE_URL,
  failedWith,
  file,
  ID,
  listOf,
  makeContext,
  PUSH_REJECTED,
  rejected,
  shippedAs,
  stopped,
  TIDES,
  unknown,
} from "#test/ship-fixture";
import { THREADS, threadRecording } from "#test/threads-fixture";

vi.mock(import("#lib/event-bus"), () => ({ onEvent: () => () => {} }));
vi.mock(import("#lib/tauri"), async (original) => ({
  ...(await original()),
  hasCapability: () => true,
  shipContext: async (worker: string) => makeContext(worker),
}));

type Props = React.ComponentProps<typeof Changes>;
type Face = Partial<Omit<Props, "changes">> & { readonly changes: ThreadChanges };

const SHA = "0123456789abcdef";
const WAITS: Partial<ShipPreflight> = {
  unstaged: [],
  ahead: 1,
  unpushed: [{ ...CLEAN, sha: "c0ffee" }],
};
const OUT: Partial<ShipPreflight> = { unstaged: [], headSha: SHA };
const PATCH = { text: "@@ -1 +1 @@\n-a\n+b\n", truncated: false };
const opened = (path: string, error: string | null = null) =>
  new Map([[path, { patch: error === null ? PATCH : null, error, seal: "s1" }]]);
const failure = { ...PUSH_REJECTED, kind: "unknown", remedy: null };
const shipped = (over: Parameters<typeof shippedAs>[0] = {}): ShipStand =>
  shippedAs({ sha: SHA, url: COMPARE_URL, ...over });
/** What a server without a worktree to read says in the place of the list. */
const NEVER = "This Thread Has No Worktree Of Its Own, So There Is Nothing To Compare.";

const recording = threadRecording();
const turn = turnsOf(recording, THREADS.harmonics.id, null).find(({ files }) => files.length > 0);

/** Each state that the tab can be in, as its props say it. */
const FACES: Readonly<Record<string, Face>> = {
  "ready to ship": { changes: at("s1") },
  "ready under another seal": { changes: at("s2") },
  "ready, with a file open": { changes: { ...at("s1"), open: opened("fit.py") } },
  "ready, of a selected turn": { changes: at("s1"), turn: turn ?? null },
  "a mode to choose": { changes: at("s1", { staged: ["fit.py"] }) },
  "only what is staged": { changes: { ...at("s1", { staged: ["fit.py"] }), mode: "staged" } },
  "nothing staged": { changes: { ...at("s1"), mode: "staged" } },
  "a commit that waits": { changes: at("s1", WAITS) },
  "every file left out": {
    changes: at("s1", { unstaged: [".env"], skipped: [{ path: ".env", reason: "A Credential" }] }),
  },
  "nothing changed": { changes: at("s1", { unstaged: [] }, listOf()) },
  "held, while the list is read again": { changes: { ...at("s1"), seal: null, reading: true } },
  "held, while the log is read": { changes: at("s1"), lack: "reading" },
  "held by a log that cannot be read": { changes: at("s1"), lack: "failed" },
  "held by a list that cannot be read": { changes: { ...at("s1"), error: "Git Timed Out" } },
  "held by a file that cannot be read": {
    changes: { ...at("s1"), open: opened("fit.py", "Git Timed Out") },
  },
  "a list that was cut": {
    changes: at("s1", {}, { ...listOf("fit.py"), truncated: true, whyTruncated: "Too Many" }),
  },
  "a turn that runs": { changes: at("s1"), busy: "turn" },
  "a question": { changes: at("s1"), busy: "question" },
  "nothing to ship by": {
    changes: { ...at("s1"), preflight: null, preflightError: { ...PUSH_REJECTED, output: null } },
  },
  "a push that was refused": { changes: at("s1", WAITS), stand: rejected("fetchAndRebase") },
  "a commit that was not pushed": { changes: at("s1", WAITS), stand: stopped },
  "a push that nobody ended": { changes: at("s1", WAITS), stand: unknown },
  "a ship on its way": { changes: at("s1"), stand: awaiting("push") },
  "a ship of which nobody hears": {
    changes: at("s1"),
    stand: awaiting(),
  },
  shipped: { changes: at("s1", OUT), stand: shipped() },
  "what went out, over the rest": {
    changes: at("s1", { ...OUT, unstaged: ["fit.py"] }),
    stand: shipped(),
  },
  "what went out, before the rest was read": {
    changes: { ...at("s1", OUT), isCurrent: false, preflightError: PUSH_REJECTED },
    stand: shipped(),
  },
  "held by a log that is too short": { changes: at("s1"), lack: "short" },
  "shipped, without its page": {
    changes: at("s1", OUT),
    stand: failedWith(failure, { sha: SHA, pushedRef: "origin/swarm/tides" }),
  },
  "other files": { changes: at("s1", { unstaged: ["tide.py"] }, listOf("tide.py")) },
  "a file that may not be shown": {
    changes: at("s1", {}, { ...listOf(), files: [file("fit.py", { withheld: "A Credential" })] }),
  },
  "reading for the first time": {
    changes: { ...at("s1"), list: null, preflight: null, reading: true },
  },
  "a list that was never read": {
    changes: { ...at("s1"), list: null, preflight: null, error: "No" },
  },
  "nothing to compare": { changes: { ...at("s1"), list: null, preflight: null, error: NEVER } },
  "a server that shows no changes": { changes: { ...at("s1"), list: null, offered: false } },
};
const NAMES = Object.keys(FACES);
/** Those that between them take every control of the others away, or disable it. */
const AFTER = [
  "ready under another seal",
  "nothing changed",
  "held by a list that cannot be read",
  "a list that was cut",
  "a turn that runs",
  "nothing to ship by",
  "a ship on its way",
  "shipped",
  "other files",
  "a list that was never read",
  "a server that shows no changes",
];
const faceOf = (name: string): Face => {
  const face = FACES[name];
  if (face === undefined) throw new Error(`No face is called ${name}`);
  return face;
};

/** The list of threads: in the commit that takes a control away, it takes a focus that is nowhere. */
function Rail(): React.ReactElement {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body) ref.current?.focus();
  });
  return (
    <nav className="rail">
      <button ref={ref} type="button">
        A Thread
      </button>
    </nav>
  );
}

const drawn = (face: Face): React.ReactElement => (
  <>
    <Rail />
    <main data-tile={ID} tabIndex={-1}>
      <div role="log" tabIndex={-1} />
      <aside className="panel">
        <button type="button" role="tab" aria-selected>
          Changes
        </button>
        <div className="panel-body" role="tabpanel" tabIndex={-1}>
          <Changes
            thread={TIDES}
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
            {...face}
          />
        </div>
      </aside>
    </main>
  </>
);

const STOPS =
  'button:enabled, input:enabled, textarea, summary, h3[tabindex], .ship-notice[tabindex], [role="region"][tabindex="0"]';
const stopsIn = (container: HTMLElement): readonly HTMLElement[] => [
  ...container.querySelectorAll<HTMLElement>(`.panel-body :is(${STOPS})`),
];
const nameOf = (one: Element | null): string =>
  one === null
    ? "nothing"
    : one === document.body
      ? "the body"
      : `${one.tagName.toLowerCase()} "${(one.getAttribute("aria-label") ?? one.textContent ?? "").slice(0, 40)}"`;

afterEach(() => {
  cleanup();
  useOwnShips.setState({ ships: new Map() });
});

describe("a control that is taken away with the focus on it", () => {
  it.each(NAMES)("leaves it in the panel: from %s", async (from) => {
    const lost: string[] = [];
    if (from === "a ship of which nobody hears")
      useOwnShips.setState({
        ships: new Map([[ID, { id: "elsewhere", at: 0, how: "lost", cmd: "git_push" }]]),
      });
    const count = stopsIn(render(drawn(faceOf(from))).container).length;
    cleanup();
    for (const to of AFTER) {
      if (to === from) continue;
      for (let index = 0; index < count; index += 1) {
        const { container, rerender, unmount } = render(drawn(faceOf(from)));
        const held = stopsIn(container)[index];
        held?.focus();
        const name = nameOf(held ?? null);
        rerender(drawn(faceOf(to)));
        // The observers of the change have run.
        await Promise.resolve();
        const now = document.activeElement;
        const isKept = now?.closest(".panel") != null && !now.matches(":disabled");
        if (!isKept) lost.push(`${name} -> ${to}: ${nameOf(now)}`);
        unmount();
      }
    }
    expect(lost).toEqual([]);
  });
});

describe("the guard of the tab", () => {
  const row = () => {
    const [one] = stopsIn(document.body).filter((each) => each.matches(".changed"));
    if (one === undefined) throw new Error("No file");
    return one;
  };
  const taken = async (rerender: ReturnType<typeof render>["rerender"]): Promise<void> => {
    rerender(drawn(faceOf("a turn that runs")));
    rerender(drawn(faceOf("other files")));
    await Promise.resolve();
  };

  it("takes nothing from who went to the list of threads, whatever goes in the tab after that", async () => {
    const { rerender, getByRole } = render(drawn(faceOf("ready to ship")));
    row().focus();
    const thread = getByRole("button", { name: "A Thread" });
    thread.focus();
    await taken(rerender);
    expect(thread).toHaveFocus();
  });

  it("goes on in a window that somebody left, where no focus that is given is told of", async () => {
    const { rerender } = render(drawn(faceOf("a push that was refused")));
    row().focus();
    const listeners = new AbortController();
    const { signal } = listeners;
    window.addEventListener("focusin", (event) => event.stopImmediatePropagation(), {
      capture: true,
      signal,
    });
    // The file goes, and then the heading that had the focus after it.
    rerender(drawn({ ...faceOf("other files"), stand: rejected(null) }));
    await Promise.resolve();
    expect(nameOf(document.activeElement)).toBe('h3 "Whole Thread"');
    rerender(drawn(faceOf("a list that was never read")));
    await Promise.resolve();
    expect(nameOf(document.activeElement)).toBe('button "Changes"');
    listeners.abort();
  });
});
