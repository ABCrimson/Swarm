// The recorder in Chromium and WebKit on the recorded night, with the app's
// stylesheets, mounted in a box of a set size: it lays itself out by that box
// and not by the window. The strip is a canvas, so what a press does to it is
// read from the grip, the fold tabs, the live region and the details card.

import "#test/browser-styles";
import "#styles/shell.css";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Recorder } from "#components/recorder/Recorder";
import { ViewDoorsContext } from "#hooks/useViewDoors";
import type { DomainEvent } from "#lib/event-bus";
import { watchAbsence } from "#lib/recorder/absence";
import { type LogSource, PAGE_EVENTS } from "#lib/recorder/feed";
import { recordedNight } from "#test/recorded-night";

const night = recordedNight();
// The night ends 50 seconds ago. The clock stays the real one: a held clock
// would also hold the time limit of every retried assertion.
const LATER = Date.now() - 50_000 - (night.events.at(-1)?.ts ?? 0);
const EVENTS = night.events.map((event) => ({ ...event, ts: event.ts + LATER }));

const LAST = EVENTS.at(-1)?.seq ?? 0;

/** The night four times, a day apart, each with workers of its own that have the same names. */
function fourNights(): DomainEvent[] {
  return [3, 2, 1, 0].flatMap((back) => {
    const text = JSON.stringify(EVENTS).replaceAll(
      /[0-9a-f]{8}(?=-[0-9a-f]{4}-)/g,
      (id) => `${id.slice(0, 7)}${(Number.parseInt(id.slice(7), 16) + back) % 16}`,
    );
    return (JSON.parse(text) as DomainEvent[]).map(({ seq, ts, type, payload }) => ({
      seq: seq + (3 - back) * LAST,
      ts: ts - back * 86_400_000,
      type,
      payload,
    }));
  });
}

/** The night with a page of events more in its middle, so that the newest page begins there. */
function longNight(): DomainEvent[] {
  const at = night.seqOf("codexAsked");
  const ts = EVENTS.find(({ seq }) => seq === at)?.ts ?? 0;
  const workerId = night.workers["Night Desk"];
  return [
    ...EVENTS.filter(({ seq }) => seq <= at),
    ...Array.from({ length: PAGE_EVENTS }, (_, i) => ({
      seq: at + 1 + i,
      ts,
      type: "worker_state",
      payload: { workerId, state: "running" },
    })),
    ...EVENTS.filter(({ seq }) => seq > at).map((event) => ({
      ...event,
      seq: event.seq + PAGE_EVENTS,
    })),
  ];
}

/** The night, and more than a page of events of Night Desk from `after` milliseconds past its end on. */
function nightBefore(after: number): DomainEvent[] {
  const end = EVENTS.at(-1)?.ts ?? 0;
  const workerId = night.workers["Night Desk"];
  return [
    ...EVENTS,
    ...Array.from({ length: PAGE_EVENTS + 200 }, (_, i) => ({
      seq: LAST + 1 + i,
      ts: end + after + i,
      type: "worker_state",
      payload: { workerId, state: "running" },
    })),
  ];
}

/** The night with another name for one of its workers. */
function renamed(worker: keyof typeof night.workers, name: string): DomainEvent[] {
  return EVENTS.map((event) =>
    event.type === "worker_spawned" &&
    Reflect.get(Object(event.payload), "workerId") === night.workers[worker]
      ? { ...event, payload: { ...Object(event.payload), name } }
      : event,
  );
}

/** A log that holds the night, and what `say` adds to it live. */
function logOf(events: readonly DomainEvent[] = EVENTS): LogSource {
  const madeIn = casesOver;
  return {
    read: async (afterSeq, limit) => {
      const after = events.filter(({ seq }) => seq > afterSeq);
      const page = after.slice(0, limit);
      return { events: page, through: after.length > limit ? (page.at(-1)?.seq ?? null) : null };
    },
    subscribe: (listener) => {
      // The reader of a case that has ended reads on, and begins anew where its log failed.
      if (madeIn === casesOver) say = listener;
      return () => undefined;
    },
    head: () => events.at(-1)?.seq ?? 0,
  };
}
let say: (event: DomainEvent) => void = () => undefined;
/** How many cases have ended. */
let casesOver = 0;

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  casesOver += 1;
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
  vi.restoreAllMocks();
});

async function mount(
  width: number,
  height: number,
  props: Partial<React.ComponentProps<typeof Recorder>> = {},
) {
  // Under 760 the window has one column, and a box with room for a gutter has none there either.
  await page.viewport(Math.max(width < 640 ? 500 : 760, width), height);
  host = document.createElement("div");
  host.style.cssText = `position:fixed;inset:0 auto auto 0;width:${width}px;height:${height}px`;
  document.body.append(host);
  root = createRoot(host);
  const onOpenWorker = vi.fn();
  root.render(
    <Recorder
      source={logOf()}
      live={new Set(Object.values(night.workers))}
      onOpenWorker={onOpenWorker}
      onSpawn={() => undefined}
      {...props}
    />,
  );
  await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
  return { onOpenWorker };
}

const grip = () => page.getByRole("slider", { name: "Playhead" });
async function focusGrip(): Promise<void> {
  await expect.element(grip()).toBeVisible();
  (grip().element() as HTMLElement).focus();
}
const said = () => host?.querySelector(".rec > [role=status]")?.textContent ?? "";

type Fire = (type: string, at: readonly [x: number, y: number], buttons: number) => void;

/** Sends made-up pointer events to the strip, at its own pixels. */
function pointer(pointerType: "mouse" | "touch", pointerId: number): Fire {
  const stage = host?.querySelector(".rec-stage");
  if (!(stage instanceof HTMLElement)) throw new Error("no strip");
  const box = stage.getBoundingClientRect();
  // A made-up pointer cannot be captured.
  vi.spyOn(Element.prototype, "setPointerCapture").mockImplementation(() => undefined);
  return (type, [x, y], buttons) =>
    stage.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId,
        pointerType,
        isPrimary: pointerId === 1,
        button: type === "pointermove" ? -1 : 0,
        buttons,
        clientX: box.left + x,
        clientY: box.top + y,
      }),
    );
}

/** A pointer that goes down at the first point of the strip, over the others, and up at the last. */
function sweep(points: readonly (readonly [x: number, y: number])[]): void {
  const fire = pointer("mouse", 1);
  const [first] = points;
  const last = points.at(-1);
  if (first === undefined || last === undefined) return;
  fire("pointerdown", first, 1);
  for (const point of points.slice(1)) fire("pointermove", point, 1);
  fire("pointerup", last, 0);
}

/** The middle of the first fold's tab, in the strip's pixels. */
function foldX(): number {
  const tab = host?.querySelector(".rec-tab")?.getBoundingClientRect();
  const stage = host?.querySelector(".rec-stage")?.getBoundingClientRect();
  if (tab === undefined || stage === undefined) throw new Error("no fold in view");
  return tab.left + tab.width / 2 - stage.left;
}

describe("the pointer", () => {
  it("drags the playhead into a fold, and the grip says how long it was quiet", async () => {
    await mount(1160, 820);
    await expect.element(grip()).toHaveTextContent("Now");
    const x = foldX();
    sweep([
      [x - 200, 150],
      [x - 100, 150],
      [x, 150],
    ]);
    await expect.poll(() => grip().element().textContent).toMatch(/, Quiet 1 h 50 min$/);
    await expect.element(page.getByRole("button", { name: "Jump To Now" })).toBeVisible();
    expect(said()).toMatch(/1 Waiting On You, 0 Working$/);
  });

  it("opens a fold with a press on it and folds it with its tab", async () => {
    await mount(1160, 820);
    await expect.element(grip()).toBeVisible();
    const x = foldX();
    sweep([[x, 120]]);
    await expect.poll(said).toBe("1 h 50 min Of Quiet, Opened");
    const tab = page.getByRole("button", { name: /1 h 50 min/ }).first();
    await expect.element(tab).toHaveAttribute("aria-pressed", "false");
    await tab.click();
    await expect.poll(said).toBe("1 h 50 min Of Quiet, Folded");
  });
});

describe("the folds' tabs", () => {
  const covered = () =>
    Array.from(host?.querySelectorAll(".rec-tab[data-covered]") ?? [], (tab) => tab.textContent);

  it("make way for the grip only while the playhead is inside their fold", async () => {
    await mount(1160, 820);
    await expect.element(grip()).toHaveTextContent("Now");
    // At both of these the grip is as close to a tab as it gets without being in its fold.
    for (const need of ["CSV Importer Went Silent", "Soak Test Stopped"]) {
      await page.getByRole("button", { name: need, exact: false }).first().click();
      await expect.poll(said).toMatch(need.split(" ")[0] ?? need);
      expect(covered()).toEqual([]);
      const { bottom } = grip().element().getBoundingClientRect();
      for (const tab of host?.querySelectorAll(".rec-tab") ?? []) {
        expect(tab.getBoundingClientRect().top).toBeGreaterThanOrEqual(bottom);
      }
    }
    const x = foldX();
    sweep([
      [x - 200, 150],
      [x, 150],
    ]);
    await expect.poll(covered).toEqual(["1 h 50 min"]);
  });
});

describe("two fingers", () => {
  it("stretch the strip about the place between them, without moving the playhead", async () => {
    await mount(1160, 820);
    await expect.element(grip()).toHaveTextContent("Now");
    await expect.poll(() => host?.querySelector(".rec-reel")).toBeNull();
    const [one, two] = [pointer("touch", 1), pointer("touch", 2)];
    one("pointerdown", [400, 150], 1);
    two("pointerdown", [500, 150], 1);
    one("pointermove", [300, 150], 1);
    two("pointermove", [600, 150], 1);
    // The window on the whole strip comes with a strip that is longer than it.
    await expect.poll(() => host?.querySelector(".rec-reel")).not.toBeNull();
    one("pointerup", [300, 150], 0);
    two("pointerup", [600, 150], 0);
    expect(said()).toBe("");
    await page.getByRole("button", { name: "Show All" }).click();
    await expect.element(grip()).toHaveTextContent("Now");
  });
});

describe("the keyboard", () => {
  it("opens and folds all quiet, and stretches to the selected chain", async () => {
    await mount(1160, 820);
    await focusGrip();
    const folds = page.getByRole("button", { name: "Fold Quiet" });
    await userEvent.keyboard("f");
    await expect.poll(said).toBe("All Quiet Is Open At True Scale");
    await expect.element(folds).toHaveAttribute("aria-pressed", "false");
    await userEvent.keyboard("f");
    await expect.poll(said).toBe("All Quiet Is Folded");
    await expect.element(folds).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("t");
    await expect.poll(said).toBe("Select A Mark First");
    await userEvent.keyboard("wt");
    await expect.poll(said).toMatch(/ In View, The Whole Chain$/);
    await expect.poll(() => host?.querySelector(".rec-reel")).not.toBeNull();
  });

  it("never loses the focus to the page: the details give it back to the strip", async () => {
    await mount(1160, 820);
    await focusGrip();
    const details = page.getByRole("region", { name: /^Search Index/ });
    await userEvent.keyboard("w{Enter}");
    await expect.element(details).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(grip()).toHaveFocus();
    await expect.element(details).not.toBeInTheDocument();
    await userEvent.keyboard("w");
    await details.getByRole("button", { name: "Close The Details" }).click();
    await expect.element(grip()).toHaveFocus();
  });

  it("follows a press that takes its own button away", async () => {
    await mount(1160, 820);
    await expect.element(grip()).toBeVisible();
    const press = async (button: Element | null | undefined) => {
      if (!(button instanceof HTMLElement)) throw new Error("no button to press");
      button.focus();
      await userEvent.keyboard("{Enter}");
    };
    await press(host?.querySelector(".rec-just button"));
    const details = () => host?.querySelector(".rec-card");
    await expect.poll(() => details()?.contains(document.activeElement)).toBe(true);
    await press(details()?.querySelector(".rec-chain button"));
    await expect.poll(() => details()?.contains(document.activeElement)).toBe(true);
    await press(page.getByRole("button", { name: "Jump To Now" }).element());
    await expect.element(page.getByRole("button", { name: "Jump To Now" })).not.toBeInTheDocument();
    await expect.element(grip()).toHaveFocus();
  });

  it("goes from a stretch that opens to the strip, and from a filter to the list", async () => {
    await mount(700, 900, { source: logOf(fourNights()), live: null });
    await page.getByRole("button", { name: "Show All" }).click();
    const cluster = () => host?.querySelector(".rec-cluster");
    await expect.poll(cluster).toBeTruthy();
    (cluster() as HTMLElement).focus();
    expect(said()).toBe("All That Is Loaded Is In View");
    await userEvent.keyboard("{Enter}");
    await expect.element(grip()).toHaveFocus();
    expect(said()).toMatch(/^\w+ \d+, \d+ h.* In View$/);
    const more = page.getByRole("button", { name: /^And \d+ / }).element();
    (more as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const every = page.getByRole("button", { name: "Show Every Loaded Mark" });
    await expect.element(every).toBeVisible();
    (every.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("region", { name: "Recording, As A List" })).toHaveFocus();
  });

  it("lets go of a selection with Escape from anywhere in the recorder", async () => {
    await mount(1160, 820);
    await expect.element(grip()).toBeVisible();
    const need = page.getByRole("button", { name: /^CSV Importer Went Silent/ });
    (need.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => host?.querySelector(".rec-card")).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => host?.querySelector(".rec-card")).toBeNull();
    await expect.element(grip()).toHaveFocus();
  });

  it("stays with the strip when the window on the whole strip is dragged", async () => {
    await mount(1160, 820);
    await focusGrip();
    await userEvent.keyboard("++");
    await expect.poll(() => host?.querySelector(".rec-reel")).toBeTruthy();
    (page.getByRole("button", { name: "Show All" }).element() as HTMLElement).focus();
    const reel = host?.querySelector(".rec-reel");
    if (!(reel instanceof HTMLElement)) throw new Error("no reel");
    await userEvent.click(reel, { position: { x: 40, y: 10 } });
    await expect.element(grip()).toHaveFocus();
  });

  it("plays from mark to mark when motion is reduced", async () => {
    const real = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      real(query.includes("reduced-motion") ? "all" : query),
    );
    await mount(1160, 820);
    await focusGrip();
    await userEvent.keyboard("{Home} ");
    await expect.element(page.getByRole("button", { name: "Pause" })).toBeVisible();
    const seen = new Set<string>();
    await expect
      .poll(() => seen.add(grip().element().textContent ?? "").size, { timeout: 5000 })
      .toBeGreaterThan(3);
    // Every stop is a mark, never a time between two.
    const starts = new Set(EVENTS.map(({ ts }) => new Date(ts).toTimeString().slice(0, 8)));
    for (const time of seen) expect(starts).toContain(time);
    await userEvent.keyboard(" ");
    await expect.element(page.getByRole("button", { name: "Play" })).toBeVisible();
  });

  it("goes to what waits, and opens its worker from the details", async () => {
    const { onOpenWorker } = await mount(1160, 820);
    await focusGrip();
    await userEvent.keyboard("w");
    await expect.poll(said).toMatch(/^Search Index\. Asked You To Run pnpm migrate/);
    await userEvent.keyboard("{Enter}");
    const details = page.getByRole("region", { name: /^Search Index/ });
    await expect.element(details).toHaveFocus();
    await details.getByRole("button", { name: "Open Search Index" }).click();
    expect(onOpenWorker).toHaveBeenCalledWith(night.workers["Search Index"]);
  });

  it("keeps a lane through End, so Left finds its last mark", async () => {
    await mount(1160, 820);
    await focusGrip();
    await userEvent.keyboard("{ArrowDown}{End}");
    await expect.element(grip()).toHaveTextContent("Now");
    await userEvent.keyboard("{ArrowLeft}");
    expect(said()).toMatch(/^Night Desk\. /);
  });
});

describe("the list", () => {
  it("has a row for each quiet stretch between the moments", async () => {
    await mount(1160, 820);
    await page.getByRole("button", { name: "List" }).click();
    const table = page.getByRole("table");
    await expect.element(table).toBeVisible();
    await expect.element(table.getByText(/1 h 50 min/).first()).toBeInTheDocument();
    await expect.element(table.getByText(/2 h 31 min/).first()).toBeInTheDocument();
  });
});

describe("a narrow box", () => {
  it("scrolls down only, with the workers in a sheet over the strip", async () => {
    await mount(364, 780);
    // Only a loaded recording has the grip, and with it the page that scrolls.
    await focusGrip();
    const scroller = host?.querySelector(".rec-page");
    // WebKit's scroll bar takes its width from the page.
    const width = scroller?.clientWidth;
    expect(width).toBeGreaterThan(350);
    // The dark side of the playhead ends at the strip's edge, and does not widen the page.
    await expect.poll(() => host?.querySelector(".rec-veil")).toBeVisible();
    expect(scroller?.scrollWidth).toBe(width);
    await userEvent.keyboard("{ArrowLeft}{Escape}");
    expect(scroller?.scrollWidth).toBe(width);
    await page.getByRole("button", { name: "Threads" }).click();
    const sheet = host?.querySelector(".rec-sheet:not([hidden])");
    await expect.poll(() => sheet?.textContent).toMatch(/Night Desk.*Search Index/s);
  });
});

describe("a page beside the threads", () => {
  const doors = { back: vi.fn(), openThread: vi.fn(), openStep: vi.fn(), newThread: vi.fn() };
  /** As the shell shows it, in the room that its list of threads leaves. */
  async function beside(
    width: number,
    height: number,
    source: LogSource = logOf(),
    across = width < 760 ? Math.max(500, width) : width + 264,
  ) {
    await page.viewport(across, height);
    host = document.createElement("div");
    host.style.cssText = `position:fixed;inset:0 auto auto 0;width:${width}px;height:${height}px`;
    document.body.append(host);
    root = createRoot(host);
    root.render(
      <ViewDoorsContext value={doors}>
        <button type="button">Row</button>
        <main className="view" data-view="recorder">
          <Recorder
            source={source}
            live={new Set(Object.values(night.workers))}
            onOpenWorker={doors.openThread}
            onSpawn={doors.newThread}
          />
        </main>
      </ViewDoorsContext>,
    );
    await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
  }
  const left = (selector: string) => {
    const element = host?.querySelector(selector);
    if (element == null) throw new Error(`no ${selector}`);
    return element.getBoundingClientRect().left;
  };

  it.each([
    [1656, 1080],
    [1176, 900],
    [760, 768],
  ])("begins its words on the axis of every page, and fits, at %i by %i", async (width, height) => {
    await beside(width, height);
    await expect.element(grip()).toBeVisible();
    for (const words of ["h1", ".rec-digest", ".rec-lane-name", ".rec-totals h2"]) {
      expect(left(words), words).toBe(76);
    }
    const { fontSize, fontWeight } = getComputedStyle(
      page.getByRole("heading", { level: 1 }).element(),
    );
    expect([fontSize, fontWeight]).toEqual(["13px", "600"]);
    const scroller = host?.querySelector(".rec-page");
    expect(scroller?.scrollHeight).toBe(scroller?.clientHeight);
  });

  // The room beside the list in windows of 1440, 1024, 899, 800 by 500 and 760 px.
  it.each([
    [1176, 900],
    [760, 768],
    [720, 700],
    [635, 700],
    [536, 500],
    [496, 700],
  ])(
    "has its title where a thread has it, and its dates on the axis or beside it, at %i by %i",
    async (width, height) => {
      await beside(width, height, logOf(), width < 500 && height > 700 ? 500 : width + 264);
      await expect.element(grip()).toBeVisible();
      const title = page.getByRole("heading", { level: 1 }).element().getBoundingClientRect();
      const top = host?.querySelector("main")?.getBoundingClientRect().top ?? 0;
      // As `.tile-head` sets it: a line of 28 pixels in 48.
      expect(title.top - top).toBe(10);
      const dates = host?.querySelector(".page-head > p")?.getBoundingClientRect();
      expect(dates?.left).toBe((dates?.top ?? 0) >= title.bottom ? title.left : title.right + 12);
    },
  );

  it.each([
    [1176, 900, 76],
    [536, 500, 44],
    [390, 780, 28],
  ])(
    "says that it holds nothing on the axis of every page, at %i by %i",
    async (width, height, axis) => {
      await beside(width, height, logOf([]), width < 500 ? 500 : width + 264);
      await expect.element(page.getByText("Nothing Recorded Yet")).toBeVisible();
      for (const words of ["h1", ".rec-blank h2", ".rec-blank p", ".rec-blank button"]) {
        if (width >= 760 || words !== "h1") expect(left(words), words).toBe(axis);
      }
    },
  );

  it("shows its tools in one order at every width, from the axis on", async () => {
    for (const [width, height, axis] of [
      [1176, 900, null],
      [536, 500, 44],
      [390, 780, 28],
    ] as const) {
      await beside(width, height, logOf(), width < 500 && height > 700 ? 500 : width + 264);
      await expect.element(grip()).toBeVisible();
      const tools = [...(host?.querySelectorAll(".rec-tools button") ?? [])];
      expect(tools.map((tool) => tool.getAttribute("aria-label") ?? tool.textContent)).toEqual([
        "Strip",
        "List",
        "Fold Quiet",
        "Squeeze The Strip",
        "Show All",
        "Stretch The Strip",
      ]);
      const plate = left(".rec-tools button");
      if (axis !== null) expect(plate).toBe(axis);
      root?.unmount();
      host?.remove();
    }
  });

  it("has a finger's target for all that is pressed in one column, and its title in view", async () => {
    await beside(390, 780);
    await focusGrip();
    const small = () =>
      // A number in a sentence is as high as its line.
      [...(host?.querySelectorAll("main button:not(.rec-count)") ?? [])]
        .filter((button) => button.checkVisibility({ visibilityProperty: true }))
        .filter((button) => {
          const { width, height } = button.getBoundingClientRect();
          return width < 43.5 || height < 43.5;
        })
        .map(({ outerHTML }) => outerHTML.slice(0, 120));
    expect(small()).toEqual([]);
    // The rows of the ruler are 24 pixels high, and what reaches further takes nothing of another's.
    const over = [...(host?.querySelectorAll(".rec-tab, .rec-left") ?? [])].filter((button) => {
      const { left, width, top } = button.getBoundingClientRect();
      return [1, 23].some((y) => {
        const hit = document.elementFromPoint(left + width / 2, top + y);
        return hit?.closest(".rec-grip") == null && !button.contains(hit);
      });
    });
    expect(over.map(({ textContent }) => textContent)).toEqual([]);
    const tabs = [...(host?.querySelectorAll(".rec-tab") ?? [])];
    const { bottom } = grip().element().getBoundingClientRect();
    expect(tabs.length).toBeGreaterThan(0);
    for (const tab of tabs) {
      expect(tab.getBoundingClientRect().top).toBeGreaterThanOrEqual(bottom);
    }
    // The marks of a lane begin where the target of its name ends.
    const lane = host?.querySelector(".rec-lane");
    expect(lane?.getBoundingClientRect().height).toBe(44);
    await userEvent.keyboard("w");
    await expect.poll(() => host?.querySelector(".rec-card")).toBeTruthy();
    expect(small()).toEqual([]);
    const title = page.getByRole("heading", { level: 1 }).element();
    expect(title.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    await page.getByRole("button", { name: "Close The Details" }).click();
    await page.getByRole("button", { name: "List", exact: true }).click();
    expect(small()).toEqual([]);
  });

  it("takes no focus from the list of threads when the log arrives", async () => {
    const good = logOf();
    const { promise, resolve } = Promise.withResolvers<void>();
    await beside(1176, 900, {
      ...good,
      read: async (...page) => {
        await promise;
        return good.read(...page);
      },
    });
    await expect.element(page.getByText("Reading The Log")).toBeVisible();
    await expect.element(page.getByRole("heading", { level: 1 })).toHaveFocus();
    const row = page.getByRole("button", { name: "Row" });
    (row.element() as HTMLElement).focus();
    resolve();
    await expect.element(grip()).toBeVisible();
    await expect.element(row).toHaveFocus();
  });
});

describe("the list of a narrow box", () => {
  it("has the height to be read in", async () => {
    await mount(364, 780);
    await page.getByRole("button", { name: "List" }).click();
    await expect.element(page.getByRole("table")).toBeVisible();
    expect(host?.querySelector(".rec-list")?.clientHeight).toBeGreaterThan(400);
  });
});

describe("the sheets of a narrow box", () => {
  it("shows a selection over the strip and gives the focus back when closed", async () => {
    await mount(364, 780);
    const workers = page.getByRole("button", { name: "Threads" });
    await workers.click();
    await expect.element(workers).toHaveAttribute("aria-expanded", "true");
    const sheet = host?.querySelector(".rec-sheet");
    if (!(sheet instanceof HTMLElement)) throw new Error("no sheet");
    await page
      .elementLocator(sheet)
      .getByRole("button", { name: /^Rate Limiter/ })
      .click();
    const details = page.getByRole("region", { name: /^Rate Limiter: Killed/ });
    await expect.element(details).toBeVisible();
    await expect.element(workers).toHaveAttribute("aria-expanded", "false");
    // The bar stays in reach under the sheet, inside the box.
    const box = sheet.getBoundingClientRect();
    expect(box.bottom).toBeLessThanOrEqual(workers.element().getBoundingClientRect().top);
    await details.getByRole("button", { name: "Close The Details" }).click();
    await expect.element(grip()).toHaveFocus();
    expect(sheet.hidden).toBe(true);
  });
});

describe("a log that grows", () => {
  const row = (after: number, type: string, payload: object): DomainEvent => ({
    seq: LAST + after,
    ts: Date.now(),
    type,
    payload,
  });

  it("leaves a playhead in the past where it is, and shows a type it does not know as a plain mark", async () => {
    await mount(1160, 820);
    await focusGrip();
    await userEvent.keyboard("{Home}");
    const start = grip().element().textContent;
    say(row(1, "worker_teleported", { workerId: night.workers["Night Desk"] }));
    const jump = page.getByRole("button", { name: "Jump To Now" });
    await expect.element(jump).toBeVisible();
    await page.getByRole("button", { name: "List" }).click();
    const known = page.getByRole("table").getByText("Worker Teleported");
    await expect.element(known.first()).toBeInTheDocument();
    await page.getByRole("button", { name: "Strip" }).click();
    expect(grip().element().textContent).toBe(start);
    await jump.click();
    await expect.element(grip()).toHaveTextContent("Now");
  });
});

describe("a gap in what is loaded", () => {
  it("gives the focus on when its tab has had the log read again", async () => {
    const good = logOf();
    let failures = 0;
    const read: LogSource["read"] = (...page) =>
      failures-- > 0 ? Promise.reject(new Error("database is locked")) : good.read(...page);
    await mount(1160, 820, { source: { ...good, read } });
    await expect.element(grip()).toBeVisible();
    failures = 1;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const payload = { workerId: night.workers["Night Desk"], state: "running" };
    say({ seq: LAST + 9, ts: Date.now(), type: "worker_state", payload });
    const tab = page.getByRole("button", { name: "Not Loaded", exact: true });
    await expect.element(tab).toBeVisible();
    await expect.element(page.getByText(/^No Loaded Request|Was Waiting On You$/)).toBeVisible();
    (tab.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(tab).not.toBeInTheDocument();
    await expect.element(grip()).toHaveFocus();
  });
});

describe("some of the workers", () => {
  it("shows their lanes and nobody else's", async () => {
    await mount(1160, 820, {
      workers: new Set([night.workers["CSV Importer"]]),
      title: "CSV Importer",
    });
    await expect
      .element(page.getByRole("heading", { name: "CSV Importer", level: 1 }))
      .toBeVisible();
    await expect.poll(() => host?.querySelectorAll(".rec-lane").length).toBe(1);
    // What waits elsewhere is not this one's to tell, and neither is that it might.
    expect(host?.querySelector(".rec-calm")?.textContent).toBe("Nothing Is Waiting On You");
  });

  it("speaks only of those whose chat asks", async () => {
    const { workers } = night;
    await mount(1100, 800, {
      workers: new Set([workers["Docs Sweep"], workers["Invoice PDF"]]),
      asking: [workers["Night Desk"], workers["Docs Sweep"]],
    });
    const brief = page.getByRole("region", { name: "What Needs You" });
    await expect
      .element(brief.getByRole("heading"))
      .toHaveTextContent("Docs Sweep Asks You In Its Chat");
    await expect.element(page.getByText("1 Waiting On You, 0 Working")).toBeVisible();
  });

  it("does not say that nothing is recorded of one whose events are not loaded", async () => {
    await mount(1160, 820, {
      source: logOf(nightBefore(0)),
      workers: new Set([night.workers["CSV Importer"]]),
    });
    await expect.element(page.getByText("No Thread Is Loaded Yet")).toBeVisible();
    await page.getByRole("button", { name: "Load Up To 5,000 Earlier Events" }).click();
    await expect.element(grip()).toBeVisible();
    await expect.poll(() => host?.querySelectorAll(".rec-lane").length).toBe(1);
  });
});

describe("a log whose starts are not loaded", () => {
  it("takes the names from its props, and the money from nobody in particular", async () => {
    const starts = new Set(["worker_spawned", "agent_session_started"]);
    await mount(1160, 820, {
      source: logOf(EVENTS.filter(({ type }) => !starts.has(type))),
      names: new Map(Object.entries(night.workers).map(([name, id]) => [id, name])),
    });
    await expect
      .element(page.getByRole("button", { name: /^CSV Importer Went Silent/ }))
      .toBeVisible();
    const lanes = () => host?.querySelector(".rec-gutter")?.textContent;
    await expect.poll(lanes).toMatch(/Flaky Ledger Test/);
    const spent = page.getByRole("heading", { name: /^Spent On Agents By / });
    await expect.element(spent).toBeVisible();
  });
});

describe("an agent that died before it gave a cost", () => {
  it("has no price put on it", async () => {
    const workerId = night.workers["Search Index"];
    const rows = [
      ["worker_spawned", { name: "Search Index" }],
      [
        "agent_session_started",
        { provider: "claude_code", sessionKey: "s", capabilities: { nativeCost: true } },
      ],
      ["agent_tool_call", { turnId: "t", toolUseId: "c", name: "Bash", input: {} }],
      [
        "agent_turn_settled",
        {
          turnId: "t",
          status: "error",
          error: "Process Exited Without A Receipt (exit code: 1)",
          costUsd: null,
          durationMs: 0,
        },
      ],
      ["agent_session_exited", { exitCode: 1 }],
    ] as const;
    const start = Date.now() - 60_000;
    await mount(1160, 820, {
      source: logOf(
        rows.map(([type, payload], i) => ({
          seq: i + 1,
          ts: start + i * 1000,
          type,
          payload: { workerId, ...payload },
        })),
      ),
    });
    const digest = () => host?.querySelector(".rec-digest")?.textContent;
    await expect.poll(digest).toMatch(/1 Turn Did Not Finish\. 1 Turn Gave No Cost\.$/);
    expect(host?.textContent).not.toContain("$0.00");
    const need = page.getByRole("button", { name: "Search Index Lost Its Agent Mid-Turn" });
    await expect.element(need).toBeVisible();
  });
});

describe("before there is a recording", () => {
  it("says that the log is empty, and that it could not be read", async () => {
    await mount(1160, 820, { source: logOf([]) });
    await expect.element(page.getByText("Nothing Recorded Yet")).toBeVisible();
    root?.unmount();
    host?.remove();
    const read = () => Promise.reject(new Error("database is locked"));
    await mount(1160, 820, { source: { ...logOf(), read } });
    await expect.element(page.getByRole("alert")).toBeVisible();
  });
});

describe("a log that cannot be read at first", () => {
  it("keeps the focus with the reader, through a read that fails again", async () => {
    const good = logOf();
    let failures = 2;
    const read: LogSource["read"] = (...page) =>
      failures-- > 0 ? Promise.reject(new Error("database is locked")) : good.read(...page);
    await mount(1160, 820, { source: { ...good, read } });
    const again = page.getByRole("button", { name: "Read It Again" });
    await expect.element(again).toBeVisible();
    // Nobody has pressed anything yet: the focus is not taken from where it is.
    await expect.element(again).not.toHaveFocus();
    (again.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => failures).toBe(0);
    await expect.element(again).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(grip()).toHaveFocus();
  });
});

// The boxes that the shell leaves in windows of 1440 x 900 and 1024 x 768.
describe("a long name", () => {
  it("leaves the details their facts whole and in view", async () => {
    const name = "Customer Statement Importer";
    await mount(1220, 824, { source: logOf(renamed("Search Index", name)) });
    await page.getByRole("button", { name: "Show It" }).click();
    const card = page.getByRole("region", { name: new RegExp(`^${name}: `) });
    await expect.element(card.getByRole("button", { name: `Open ${name}` })).toBeVisible();
    const [title, facts] = [
      host?.querySelector(".rec-card h2"),
      host?.querySelector(".rec-card p"),
    ];
    const pane = card.element();
    expect(title?.clientHeight).toBeLessThanOrEqual(44);
    expect(facts?.scrollWidth).toBe(facts?.clientWidth);
    expect(pane.scrollHeight).toBe(pane.clientHeight);
  });

  it("shows the reason of a denial on the lines it was written on", async () => {
    const asked = EVENTS.find(({ seq }) => seq === night.seqOf("stillWaiting"));
    if (asked === undefined) throw new Error("Nothing waits");
    await mount(1220, 824);
    await page.getByRole("button", { name: "Show It" }).click();
    await expect.poll(() => host?.querySelector(".rec-card")).toBeTruthy();
    const { workerId, turnId, requestId } = Object(asked.payload);
    const ended = { workerId, turnId, requestId, by: "user", decision: "deny" };
    const payload = { ...ended, note: "Not Now.\nUse The Copy" };
    say({ seq: LAST + 1, ts: Date.now(), type: "agent_permission_resolved", payload });
    const answer = () =>
      [...(host?.querySelectorAll<HTMLElement>(".rec-card dd") ?? [])].find((field) =>
        field.textContent.startsWith("You Denied It"),
      );
    await expect.poll(() => answer()?.textContent).toMatch(/: Not Now\.\nUse The Copy$/);
    expect(answer()?.clientHeight).toBeGreaterThan(30);
  });

  it.each([880, 1060])("has at most two lines of the card in a box %i wide", async (width) => {
    const name = "Customer Statement Importer";
    await mount(width, 824, { source: logOf(renamed("Search Index", name)) });
    await page.getByRole("button", { name: "Show It" }).click();
    const card = page.getByRole("region", { name: new RegExp(`^${name}: `) });
    await expect.element(card).toBeVisible();
    const title = host?.querySelector<HTMLElement>(".rec-card h2");
    expect(title?.clientHeight).toBeLessThanOrEqual(44);
    const close = card.getByRole("button", { name: "Close The Details" }).element();
    const [text, button] = [title?.getBoundingClientRect(), close.getBoundingClientRect()];
    expect(text?.right).toBeLessThanOrEqual(button.left);
  });

  it("does not widen a narrow page", async () => {
    const name = "The Quarterly Customer Statement Import Reworked";
    await mount(364, 780, { source: logOf(renamed("Search Index", name)) });
    await expect.element(grip()).toBeVisible();
    const scroller = host?.querySelector(".rec-page");
    expect(scroller?.scrollWidth).toBe(scroller?.clientWidth);
    const lane = page.getByRole("button", { name: new RegExp(`^${name} `) }).element();
    const state = lane.querySelector(".rec-lane-state");
    expect(state?.scrollWidth).toBe(state?.clientWidth);
  });

  it("does not make a short page scroll", async () => {
    await mount(804, 692, {
      source: logOf(renamed("Search Index", "The Quarterly Customer Statement Import Reworked")),
    });
    await expect.element(grip()).toBeVisible();
    const scroller = host?.querySelector(".rec-page");
    expect(host?.querySelector(".rec-headline")?.clientHeight).toBeGreaterThan(75);
    expect(scroller?.scrollHeight).toBe(scroller?.clientHeight);
  });
});

describe("a low box with three columns", () => {
  it.each([
    [880, 692],
    [960, 740],
    [1160, 700],
  ])("keeps what happened just before whole at %i by %i", async (width, height) => {
    await mount(width, height);
    await expect.element(grip()).toBeVisible();
    const lines = Array.from(host?.querySelectorAll(".rec-just span:last-child") ?? []).filter(
      (line) => line.getClientRects().length > 0,
    );
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const line of lines.slice(0, 4)) {
      expect(line.scrollWidth, line.textContent ?? "").toBeLessThanOrEqual(line.clientWidth);
    }
    const scroller = host?.querySelector(".rec-page");
    expect(scroller?.scrollHeight).toBe(scroller?.clientHeight);
  });
});

describe("a question in the log and one in a chat", () => {
  it("both fit in a low box, the second in a smaller size", async () => {
    await mount(804, 692, { asking: [night.workers["CSV Importer"]] });
    await expect.element(page.getByText("CSV Importer Asks You In Its Chat")).toBeVisible();
    const sizes = Array.from(host?.querySelectorAll(".rec-headline h2") ?? [], (heading) =>
      Number.parseFloat(getComputedStyle(heading).fontSize),
    );
    expect(sizes).toHaveLength(2);
    expect(sizes[1]).toBeLessThan(sizes[0] ?? 0);
    const scroller = host?.querySelector(".rec-page");
    expect(scroller?.scrollHeight).toBe(scroller?.clientHeight);
  });

  it.each([
    [804, 692],
    [1060, 724],
  ])(
    "both fit in a box of %i by %i over nights loaded in part, whose totals have a longer heading",
    async (width, height) => {
      await mount(width, height, {
        asking: [night.workers["CSV Importer"]],
        live: null,
        source: logOf(fourNights()),
      });
      await expect.element(page.getByText("CSV Importer Asks You In Its Chat")).toBeVisible();
      const last = host?.querySelector(".rec-totals p:last-child");
      expect(last?.textContent).toMatch(/Written Since Then$/);
      expect(last?.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
      const scroller = host?.querySelector(".rec-page");
      expect(scroller?.scrollHeight).toBe(scroller?.clientHeight);
    },
  );
});

describe("the totals of nights loaded in part", () => {
  /** How many lines each stamp in the heading is on. */
  const stampLines = (): number[] => {
    const heading = host?.querySelector(".rec-totals h2");
    return Array.from(heading?.childNodes ?? [])
      .flatMap((node) =>
        Array.from(
          (node.textContent ?? "").matchAll(/[A-Z][a-z]{2}\s\d+,\s\d\d:\d\d/g),
          (match) => {
            const range = document.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            return range;
          },
        ),
      )
      .map((range) => new Set(Array.from(range.getClientRects(), ({ top }) => top)).size);
  };

  it.each([
    [804, 692],
    [880, 692],
    [960, 692],
    [1160, 820],
    [1660, 1000],
  ])("are whole, and break no date, at %i by %i", async (width, height) => {
    await mount(width, height, { source: logOf(fourNights()), live: null });
    await expect.poll(stampLines).toHaveLength(2);
    expect(stampLines()).toEqual([1, 1]);
    const last = host?.querySelector(".rec-totals p:last-child");
    expect(last?.textContent).toMatch(/Written Since Then$/);
    expect(last?.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
    const scroller = host?.querySelector(".rec-page");
    expect(scroller?.scrollHeight).toBe(scroller?.clientHeight);
  });
});

describe("the bar of a narrow box", () => {
  it.each([
    ["As Loaded: 1 Waiting, 0 Working", longNight()],
    ["As Loaded: 0 Waiting, 0 Working", nightBefore(0)],
  ])("has the room to say %s", async (words, events) => {
    await mount(364, 780, { source: logOf(events), live: null });
    const counts = page.getByText(words, { exact: true });
    await expect.element(counts).toBeVisible();
    expect(counts.element().scrollWidth).toBe(counts.element().clientWidth);
  });
});

describe("a box that is made lower", () => {
  it("sets the strip into the height that is left, and does not scroll", async () => {
    await mount(1160, 900);
    const stage = () => host?.querySelector(".rec-stage")?.clientHeight ?? 0;
    await expect.poll(stage).toBeGreaterThan(400);
    if (host !== undefined) host.style.height = "740px";
    const scroller = host?.querySelector(".rec-page");
    await expect.poll(() => scroller?.scrollHeight).toBe(740);
  });
});

describe("the plate of a crowded strip", () => {
  it("stays over the dock in a narrow box, wherever the page is scrolled", async () => {
    const workers = Array.from({ length: 60 }, (_, i) => ({
      seq: i + 1,
      ts: Date.now() - (60 - i) * 1000,
      type: "worker_spawned",
      payload: { workerId: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`, name: "W" },
    }));
    await mount(420, 780, { source: logOf(workers), live: null });
    await page.getByRole("button", { name: "Show All" }).click();
    await expect.poll(() => host?.querySelector(".rec-crowd")).toBeTruthy();
    const scroller = host?.querySelector(".rec-page");
    const [plate, dock] = [host?.querySelector(".rec-crowd"), host?.querySelector(".rec-dock")];
    if (scroller == null || plate == null || dock == null) throw new Error("no plate");
    for (const top of [0, 100, scroller.scrollHeight]) {
      scroller.scrollTo({ top, behavior: "instant" });
      const [box, bar] = [plate.getBoundingClientRect(), dock.getBoundingClientRect()];
      expect(box.bottom).toBeLessThanOrEqual(bar.top);
      expect(box.top).toBeGreaterThan(0);
    }
  });
});

describe("many nights", () => {
  it("leave a name its room beside a state from another day", async () => {
    await mount(1160, 700, { source: logOf(fourNights()), live: null });
    // The first night lies before the newest page of the log, and its workers' names with it.
    const earlier = page.getByRole("button", { name: "Load Up To 5,000 Earlier Events" });
    await earlier.click();
    await expect.element(earlier).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Show All" }).click();
    await expect.poll(() => host?.querySelector(".rec-cluster")).toBeTruthy();
    const [first] = host?.querySelectorAll<HTMLElement>(".rec-cluster") ?? [];
    first?.click();
    const lane = (name: string) =>
      Array.from(host?.querySelectorAll(".rec-lane[data-single]") ?? []).find(({ textContent }) =>
        textContent?.startsWith(name),
      );
    await expect.poll(() => lane("Flaky Ledger Test")?.textContent).toMatch(/Heard \w+ \d+$/);
    const nameOf = (name: string) => lane(name)?.querySelector(".rec-lane-name");
    const flaky = nameOf("Flaky Ledger Test");
    expect(flaky?.scrollWidth).toBe(flaky?.clientWidth);
    expect(nameOf("CSV Importer")?.clientWidth).toBeGreaterThanOrEqual(68);
    expect(lane("CSV Importer")?.getAttribute("title")).toMatch(/Mid-Turn Since .*, \d\d:\d\d$/);
  });

  it("keep it in view that the list is cut to what needs a person", async () => {
    await mount(1160, 700, { source: logOf(fourNights()), live: null });
    await page.getByRole("button", { name: /^And \d+ / }).click();
    const every = page.getByRole("button", { name: "Show Every Loaded Mark" });
    await expect.element(every).toBeVisible();
    const list = host?.querySelector(".rec-list");
    // It opens at the playhead, which is at the end.
    await expect.poll(() => list?.scrollTop).toBeGreaterThan(50);
    const [note, box] = [every.element().getBoundingClientRect(), list?.getBoundingClientRect()];
    expect(note.top).toBeGreaterThan(box?.top ?? Number.POSITIVE_INFINITY);
    expect(note.bottom).toBeLessThan(box?.bottom ?? 0);
  });
});

describe("a request from before what is loaded", () => {
  const brief = () => host?.querySelector(".rec-brief")?.textContent;

  it("is not said to be missing, until the rest is loaded and names it", async () => {
    await mount(1160, 820, { source: logOf(nightBefore(0)) });
    await expect
      .poll(() => host?.querySelector(".rec-calm")?.textContent)
      .toMatch(/^No Request Since .* Is Waiting On You; Earlier Ones Are Not Loaded$/);
    expect(brief()).not.toContain("Nothing Is Waiting On You");
    expect(host?.querySelector(".rec-asof")?.textContent).toMatch(/As Loaded: None Waiting/);
    await page.getByRole("button", { name: "Load Up To 5,000 Earlier Events" }).click();
    await expect.poll(brief).toContain("Search Index Is Waiting On You");
  });

  it("is known not to exist once the log is loaded whole", async () => {
    const answered = EVENTS.filter(({ seq }) => seq !== night.seqOf("stillWaiting"));
    await mount(1160, 820, { source: logOf(answered) });
    await expect.poll(brief).toContain("Nothing Is Waiting On You");
  });
});

describe("a night that began before what is loaded", () => {
  it("is counted from where that begins, until the rest is loaded", async () => {
    await mount(1160, 820, { source: logOf(longNight()) });
    const brief = () => host?.querySelector(".rec-digest")?.textContent;
    await expect.poll(brief).toMatch(/^Since .*, Where The Loaded History Begins\. \d/);
    await page.getByRole("button", { name: "Load Up To 5,000 Earlier Events" }).click();
    await expect.poll(brief).toMatch(/^(Last Night|Since \w+ \d+, \d\d:\d\d)\. \d/);
  });
});

// Last: an absence is the module's, and stays for whatever mounts after it.
describe("a time away that began before what is loaded", () => {
  it("says that the counts are of a part of it, until the rest is loaded", async () => {
    const [back, left] = [Date.now(), (EVENTS[0]?.ts ?? 0) + 30 * 60_000];
    localStorage.setItem("swarm.recorder.absence", JSON.stringify({ seen: back, left, back }));
    watchAbsence()();
    onTestFinished(() => localStorage.removeItem("swarm.recorder.absence"));
    await mount(1160, 820, { source: logOf(longNight()) });
    const brief = () => host?.querySelector(".rec-digest")?.textContent;
    await expect.poll(brief).toMatch(/Of That Only What Came After .* Is Loaded: \d/);
    const files = page.getByText(/^\d+ Files? Written Since Then$/);
    await expect.element(files).toBeVisible();
    const earlier = page.getByRole("button", { name: "Load Up To 5,000 Earlier Events" });
    (earlier.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(brief).not.toMatch(/Is Loaded/);
    expect(brief()).toMatch(/You Were Away/);
    await expect.element(files).not.toBeInTheDocument();
    // The button went with the last of the history.
    await expect.element(grip()).toHaveFocus();
  });

  it("says that nothing of it is loaded when all of it is from before", async () => {
    // The page of events after the night ends now, and the night an hour before that page.
    const shift = 3_600_000 + PAGE_EVENTS + 200;
    const events = nightBefore(3_600_000).map((event) => ({ ...event, ts: event.ts - shift }));
    const [left, back] = [events[0]?.ts, events[EVENTS.length - 1]?.ts];
    localStorage.setItem(
      "swarm.recorder.absence",
      JSON.stringify({ seen: Date.now(), left, back }),
    );
    watchAbsence()();
    onTestFinished(() => localStorage.removeItem("swarm.recorder.absence"));
    await mount(1160, 820, { source: logOf(events) });
    const brief = () => host?.querySelector(".rec-digest")?.textContent;
    await expect.poll(brief).toMatch(/Nothing Of That Is Loaded\.$/);
    expect(brief()).not.toContain("No Turn Ended");
    await page.getByRole("button", { name: "Load Up To 5,000 Earlier Events" }).click();
    await expect.poll(brief).toContain("Finished");
  });
});
