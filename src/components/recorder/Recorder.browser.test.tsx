// The recorder in Chromium and WebKit on the recorded night, with the app's
// stylesheets, mounted in a box of a set size: it lays itself out by that box
// and not by the window. The strip is a canvas, so what a press does to it is
// read from the grip, the fold tabs, the live region and the details card.

import "#test/browser-styles";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Recorder } from "#components/recorder/Recorder";
import type { DomainEvent } from "#lib/event-bus";
import type { LogSource } from "#lib/recorder/feed";
import { recordedNight } from "#test/recorded-night";

const night = recordedNight();
// The night ends 50 seconds ago. The clock stays the real one: a held clock
// would also hold the time limit of every retried assertion.
const LATER = Date.now() - 50_000 - (night.events.at(-1)?.ts ?? 0);
const EVENTS = night.events.map((event) => ({ ...event, ts: event.ts + LATER }));

/** A log that holds the night and stays silent. */
function logOf(events: readonly DomainEvent[] = EVENTS): LogSource {
  return {
    read: async (afterSeq, limit) => {
      const after = events.filter(({ seq }) => seq > afterSeq);
      const page = after.slice(0, limit);
      return { events: page, through: after.length > limit ? (page.at(-1)?.seq ?? null) : null };
    },
    subscribe: () => () => undefined,
    head: () => 0,
  };
}

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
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
  await page.viewport(Math.max(500, width), height);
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
const said = () => host?.querySelector(".rec > [role=status]")?.textContent ?? "";

/** A pointer that goes down at the first point of the strip, over the others, and up at the last. */
function sweep(points: readonly (readonly [x: number, y: number])[]): void {
  const stage = host?.querySelector(".rec-stage");
  if (!(stage instanceof HTMLElement)) throw new Error("no strip");
  const box = stage.getBoundingClientRect();
  const fire = (type: string, [x, y]: readonly [number, number], buttons: number) =>
    stage.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: type === "pointermove" ? -1 : 0,
        buttons,
        clientX: box.left + x,
        clientY: box.top + y,
      }),
    );
  // A made-up pointer cannot be captured.
  vi.spyOn(Element.prototype, "setPointerCapture").mockImplementation(() => undefined);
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
    sweep([[x, 70]]);
    await expect.poll(said).toBe("1 h 50 min Of Quiet, Opened");
    const tab = page.getByRole("button", { name: /1 h 50 min/ }).first();
    await expect.element(tab).toHaveAttribute("aria-pressed", "false");
    await tab.click();
    await expect.poll(said).toBe("1 h 50 min Of Quiet, Folded");
  });
});

describe("the keyboard", () => {
  it("goes to what waits, and opens its worker from the details", async () => {
    const { onOpenWorker } = await mount(1160, 820);
    await expect.element(grip()).toBeVisible();
    (grip().element() as HTMLElement).focus();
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
    await expect.element(grip()).toBeVisible();
    (grip().element() as HTMLElement).focus();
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
    const surface = page.getByRole("region", { name: "Recorder" }).element();
    expect(surface.scrollWidth).toBeLessThanOrEqual(364);
    const scroller = host?.querySelector(".rec-page");
    expect(scroller?.scrollWidth).toBe(scroller?.clientWidth);
    await page.getByRole("button", { name: "Workers" }).click();
    const sheet = host?.querySelector(".rec-sheet:not([hidden])");
    await expect.poll(() => sheet?.textContent).toMatch(/Night Desk.*Search Index/s);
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
