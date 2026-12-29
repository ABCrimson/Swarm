// The thread shell's colours, faces, marks and controls in Chromium and
// WebKit, in both themes: every pair of tokens that may stand on one another,
// then the marks and the controls as the page paints them (#test/contrast).

import "#test/browser-styles";
// The build puts this sheet before shell.css, so nothing in it may count on being the last word.
import "#styles/view.css";

import "@fontsource-variable/hanken-grotesk/wght-italic.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-400.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-500.css";
import "@fontsource/ibm-plex-sans-hebrew/hebrew-400.css";
import "@fontsource/ibm-plex-sans-hebrew/hebrew-500.css";
import "#styles/shell.css";
import "#styles/spine.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { Home } from "#components/home/Home";
import { PageHeader } from "#components/layout/PageHeader";
import { Markdown } from "#components/thread/Markdown";
import { StatusMark } from "#components/thread/StatusMark";
import { type HeaderChanges, ThreadHeader } from "#components/thread/ThreadHeader";
import { SwarmToaster } from "#components/ui/Toast";
import { ViewDoorsContext } from "#hooks/useViewDoors";
import { URGENCY } from "#lib/thread/status";
import { NO_FACTS, railOrder, type ThreadRow } from "#lib/thread/threads";
import { groundsOf, ratio, token } from "#test/contrast";

const { documentElement: html } = document;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  root.unmount();
  host.remove();
  toast.dismiss();
  html.removeAttribute("data-theme");
  await page.viewport(1280, 800);
});

function draw(ui: React.ReactNode): void {
  flushSync(() => root.render(ui));
}

const GROUNDS = ["void", "surface-0", "surface-1", "surface-2"] as const;
const TEXT = ["fg-bright", "fg", "fg-muted", "live", "amber", "rose"] as const;

/** What stands on what, and the least it may differ: 4.5 for words, 3 for what is only seen. */
const PAIRS: readonly (readonly [string, string, number])[] = [
  ...TEXT.flatMap((ink) => GROUNDS.map((ground) => [ink, ground, 4.5] as const)),
  ["void", "fg-bright", 4.5],
  ["diff-add-ink", "diff-add", 4.5],
  ["diff-add-ink", "diff-add-word", 4.5],
  ["diff-del-ink", "diff-del", 4.5],
  ["diff-del-ink", "diff-del-word", 4.5],
  ["border-control", "void", 3],
  // The thumb of a scrollbar stands on the command well, too.
  ["border-control", "surface-0", 3],
  ["border-control", "surface-1", 3],
  ["border-control", "surface-2", 3],
  ["spine", "void", 3],
  ["spine-new", "void", 4.5],
  // The pressed ends of the record, never the only carrier: a floor of ours, not WCAG's.
  ["spine-faint", "void", 1.9],
];

describe.for(["dark", "light"] as const)("the %s theme", (theme) => {
  beforeEach(() => html.setAttribute("data-theme", theme));

  it("keeps every pair of colours apart", () => {
    expect(getComputedStyle(html).colorScheme).toBe(theme);
    const low = PAIRS.map(([ink, ground, least]) => ({
      pair: `${ink} on ${ground}`,
      ratio: ratio(token(ink), [token(ground)]),
      least,
    })).filter((pair) => !(pair.ratio >= pair.least));
    expect(low).toEqual([]);
  });

  it("paints every mark and every control clear of every ground", () => {
    draw(
      <div data-frame="threads">
        {GROUNDS.map((ground) => (
          <div key={ground} data-ground={ground} style={{ background: `var(--color-${ground})` }}>
            {URGENCY.map((kind) => (
              <StatusMark key={kind} kind={kind} />
            ))}
            <button type="button" className="quiet">
              Q
            </button>
            <button type="button" className="quiet" aria-expanded="true">
              Q
            </button>
            <button type="button" className="button">
              Deny
            </button>
            <button type="button" className="button main">
              Send
            </button>
            <kbd>Ctrl K</kbd>
          </div>
        ))}
        {/* A question stands on the page in the rail, and on its card in the thread: nowhere else. */}
        {(["void", "surface-2"] as const).map((ground) => (
          <div key={ground} data-ground={ground} style={{ background: `var(--color-${ground})` }}>
            <button type="button" className="button" aria-disabled="true">
              Allow Once
            </button>
          </div>
        ))}
      </div>,
    );
    const low: string[] = [];
    const judge = (el: Element, colour: string, least: number): void => {
      const grounds = groundsOf(el);
      const is = ratio(colour, grounds);
      const on = el.closest("[data-ground]")?.getAttribute("data-ground");
      if (!(is >= least)) low.push(`${el.outerHTML} on ${on}: ${is.toFixed(2)}`);
    };
    const shapes = host.querySelectorAll(".mark :is(path, circle, rect)");
    // Nine states have a shape, and Working is four lines.
    expect(shapes).toHaveLength(GROUNDS.length * 12);
    for (const shape of shapes) {
      const { fill, stroke } = getComputedStyle(shape);
      judge(shape, fill === "none" ? stroke : fill, 3);
    }
    const words = host.querySelectorAll("button, kbd");
    expect(words).toHaveLength(GROUNDS.length * 5 + 2);
    for (const el of words) judge(el, getComputedStyle(el).color, 4.5);
    expect(low).toEqual([]);
  });

  it("keeps the words of every toast readable", async () => {
    draw(<SwarmToaster />);
    const kinds = ["success", "error", "warning", "info"] as const;
    const said = ["Plain", ...kinds].map((kind) => `${kind} in ${theme}`);
    toast(said[0]);
    for (const kind of kinds) toast[kind](`${kind} in ${theme}`);
    for (const words of said) {
      const el = page.getByText(words, { exact: true });
      await expect.element(el).toBeInTheDocument();
      const { color } = getComputedStyle(el.element());
      expect(ratio(color, groundsOf(el.element())), words).toBeGreaterThanOrEqual(4.5);
    }
    toast.dismiss();
  });
});

describe("the faces", () => {
  it.for([
    ["Hanken Grotesk Variable", "400 14px", "var(--font-sans)", "Threads"],
    ["Hanken Grotesk Variable", "italic 600 14px", "var(--font-sans)", "Threads"],
    ["IBM Plex Mono", "400 12px", "var(--font-mono)", "cargo test"],
    ["IBM Plex Mono", "500 12px", "var(--font-mono)", "cargo test"],
    ["IBM Plex Sans Arabic", "400 14px", "var(--font-sans)", "مرحبا"],
    ["IBM Plex Sans Arabic", "500 14px", "var(--font-mono)", "مرحبا"],
    ["IBM Plex Sans Hebrew", "400 14px", "var(--font-sans)", "שלום"],
    ["IBM Plex Sans Hebrew", "500 14px", "var(--font-mono)", "שלום"],
  ] as const)("%s, %s, is named by the tokens and loads", async ([family, font, role, words]) => {
    draw(
      <p data-frame="threads" style={{ fontFamily: role }}>
        {words}
      </p>,
    );
    const p = host.querySelector("p");
    expect(p && getComputedStyle(p).fontFamily).toContain(family);
    const faces = await document.fonts.load(`${font} "${family}"`, words);
    expect(faces.map((face) => face.status)).toContain("loaded");
  });

  // Hanken Grotesk draws an arrow for the two signs `->`.
  it("join no signs in the frame, in words or in code", () => {
    draw(
      <div data-frame="threads">
        <p>
          a -&gt; b <code>a -&gt; b</code>
        </p>
      </div>,
    );
    for (const el of host.querySelectorAll("p, code")) {
      expect(getComputedStyle(el).fontVariantLigatures).toBe("none");
    }
  });
});

describe("the marks and the controls", () => {
  it("moves the four lines of Working one behind the other", () => {
    draw(<StatusMark kind="working" />);
    const lines = [...host.querySelectorAll("path")].map((line) => getComputedStyle(line));
    expect(lines.map((line) => line.animationName)).toEqual(["step", "step", "step", "step"]);
    expect(lines.map((line) => line.animationDelay)).toEqual(["0s", "0.25s", "0.5s", "0.75s"]);
  });

  it("gives a finger 44 px in a window of one column, and draws no more", async () => {
    draw(
      <div data-frame="threads">
        <button type="button" className="button">
          Deny
        </button>
        <button type="button" className="button" aria-disabled="true">
          Allow Once
        </button>
        <button type="button" className="button main">
          Send
        </button>
        <button type="button" className="button tall">
          Open
        </button>
        <button type="button" className="quiet" aria-label="Back" aria-expanded="true" />
      </div>,
    );
    /** How high each button is, and how much of that its background fills. */
    const heights = () => {
      const buttons = [...host.querySelectorAll("button")];
      return buttons.map((button) => {
        const { height } = button.getBoundingClientRect();
        const { backgroundClip, borderTopWidth, borderBottomWidth } = getComputedStyle(button);
        const clear = Number.parseFloat(borderTopWidth) + Number.parseFloat(borderBottomWidth);
        return `${height}, ${backgroundClip === "padding-box" ? height - clear : height} drawn`;
      });
    };
    const drawn = [28, 28, 28, 32, 28];
    expect(heights()).toEqual(drawn.map((height) => `${height}, ${height} drawn`));
    await page.viewport(390, 844);
    expect(heights()).toEqual(drawn.map((height) => `44, ${height} drawn`));
  });
});

describe("An answer", () => {
  it("fades a line or a table that goes on beyond its end, until its end is reached", async () => {
    const table = `| a | b |\n|-|-|\n| ${"wide".repeat(60)} | b |`;
    draw(
      <main className="tile" style={{ width: 400 }}>
        <Markdown
          text={`\`\`\`ts\n${"long".repeat(60)}\n\`\`\`\n\n${table}\n\n\`\`\`ts\nshort\n\`\`\``}
        />
      </main>,
    );
    const [line, wide, short] = [...host.querySelectorAll<HTMLElement>("pre, .wide")];
    if (!line || !wide || !short) throw new Error("Not drawn");
    const faded = (box: HTMLElement) =>
      Number.parseFloat(getComputedStyle(box).getPropertyValue("--wide-more"));
    await expect.poll(() => [line, wide, short].map(faded)).toEqual([24, 24, 0]);
    for (const box of [line, wide]) box.scrollTo({ left: 10_000, behavior: "instant" });
    await expect.poll(() => [line, wide].map(faded)).toEqual([0, 0]);
    // The ring of the focus would fade too.
    line.focus();
    if (line.matches(":focus-visible")) expect(getComputedStyle(line).maskImage).toBe("none");
  });
});

describe("Home", () => {
  it.for([1440, 1024, 800])(
    "stands on the axis of a thread under its brightest words, at %s",
    async (width) => {
      await page.viewport(width, 800);
      draw(view("rail"));
      const home = document.querySelector(".home > h1");
      if (home === null) throw new Error("No title");
      const { left } = home.getBoundingClientRect();
      const { color } = getComputedStyle(home);
      draw(
        <div data-frame="threads" data-depth="thread" className="shell">
          <nav className="rail" />
          <section className="tile">
            <header className="tile-head">
              <div className="tile-line">
                <h1>Tide Tables</h1>
              </div>
            </header>
          </section>
        </div>,
      );
      const thread = document.querySelector(".tile-line > h1");
      if (thread === null) throw new Error("No thread");
      expect(left).toBeCloseTo(thread.getBoundingClientRect().left, 0);
      expect(color).toBe(getComputedStyle(thread).color);
    },
  );

  const view = (depth: "rail" | "thread") => (
    <div data-frame="threads" data-depth={depth} className="shell">
      <nav className="rail" />
      <Home
        threads={{
          status: "ready",
          error: null,
          retry: () => {},
          rows: new Map(),
          order: railOrder(new Map(), []),
          now: 0,
          slots: null,
        }}
        onOpen={() => {}}
      />
    </div>
  );
});

describe("the head of a tile", () => {
  const thread: ThreadRow = {
    id: "e6ca609c",
    title: "Rewrite The Old Segments Of November And Compare Every Fingerprint",
    titleFrom: "worker",
    kind: "agent",
    status: { kind: "idle", since: 0 },
    unheard: false,
    family: "idle",
    parent: null,
    children: [],
    repoRoot: null,
    worktreePath: null,
    branch: "swarm/rewrite-the-old-segments-e6ca609c",
    inHome: false,
    baseCommit: null,
    provider: "claude_code",
    model: "gateway-opus-56",
    tier: "standard",
    open: true,
    lastSeq: 0,
    lastAt: 0,
    facts: NO_FACTS,
  };
  /** The head in a tile of `width` px: what of it is on screen, and how wide the title stands. */
  function head(
    width: number,
    title = thread.title,
    branch = thread.branch,
    model = thread.model,
    changes?: HeaderChanges,
  ) {
    draw(
      <div data-frame="threads" style={{ width }}>
        <main className="tile">
          <ThreadHeader
            panelOpen={false}
            onPanel={() => {}}
            onChanges={() => {}}
            thread={{ ...thread, title, branch, model, worktreePath: "/r/w" }}
            changes={changes}
            rows={new Map()}
            onBack={() => {}}
            onAct={() => {}}
          />
        </main>
      </div>,
    );
    const line = host.querySelector(".tile-line");
    const name = host.querySelector("h1");
    if (line === null || name === null) throw new Error("No head");
    const { bottom, right } = line.getBoundingClientRect();
    const shown = [...line.children].filter((el) => {
      const box = el.getBoundingClientRect();
      // What has no room stands in a second line, which is cut off.
      return box.width > 0 && box.top < bottom && box.right <= right + 1;
    });
    const code = host.querySelector("code")?.getBoundingClientRect();
    return {
      shown: shown.map((el) => el.className || "title"),
      title: name.getBoundingClientRect().width,
      whole: name.scrollWidth <= name.clientWidth,
      branch: code !== undefined && code.top < bottom ? code.width : 0,
    };
  }

  it.for([990, 1536, 1920])(
    "draws the end of a cut branch at its ellipsis, in a window of %i px",
    async (width) => {
      await page.viewport(width, 900);
      await document.fonts.ready;
      expect(head(width - 264, "Segments").branch).toBeGreaterThan(0);
      const [start, end] = [...host.querySelectorAll("code span")];
      if (start === undefined || end === undefined) throw new Error("No branch");
      const probe = document.createElement("span");
      probe.style.cssText = "position: absolute; white-space: pre";
      start.parentElement?.append(probe);
      const advance = (letter: string): number => {
        probe.textContent = letter.repeat(100);
        return probe.getBoundingClientRect().width / 100;
      };
      const room = start.getBoundingClientRect();
      const dots = advance("\u2026");
      const letter = advance("0");
      probe.remove();
      expect(start.scrollWidth).toBeGreaterThan(start.clientWidth);
      // An engine draws as many whole letters as fit before the ellipsis, and then nothing.
      const drawn = Math.floor((room.width - dots) / letter) * letter + dots;
      expect(end.getBoundingClientRect().left - (room.left + drawn)).toBeLessThan(1);
    },
  );

  it("has a cut branch beside a model of usual length in a window of 1440 px, and none beside a long one", async () => {
    await page.viewport(1440, 900);
    // Less than twelve letters say nothing: it goes, and the buttons stay.
    expect(head(1176, "Segments", thread.branch, "a-gateway-with-a-long-name").branch).toBe(0);
    expect(head(1176, "Segments", thread.branch, "claude-opus-5-6").branch).toBeGreaterThan(0);
  });

  it("does not cut a branch that has room, whatever letters it has", async () => {
    await document.fonts.ready;
    await page.viewport(1920, 900);
    for (const branch of ["fix/tides-e6ca609c", "fix/\u6f6e\u6c50\u8868-e6ca609c", "main"]) {
      head(1656, "Segments", branch);
      const [start] = [...host.querySelectorAll("code span")];
      expect(start?.scrollWidth, branch).toBe(start?.clientWidth);
    }
  });

  it("leaves the title its 12 letters beside what changed and how the ship stands, however wide", async () => {
    const ships = [
      null,
      "offer",
      "shipped",
      "rejected",
      "failed",
      "awaiting",
      "committed",
    ] as const;
    const counts = { files: 128, partly: true };
    const longest = { ...counts, added: 12_345, removed: 12_345 };
    const shown = (selector: string) =>
      (host.querySelector(selector)?.getBoundingClientRect().width ?? 0) > 0;
    // The window of a tile that wide, with the rail beside it from 760 px on.
    for (const [window, widths] of [
      [1440, [340, 390, 460, 500, 570, 600, 760, 1176]],
      [390, [390]],
      [340, [340]],
    ] as const) {
      await page.viewport(window, 900);
      await document.fonts.ready;
      for (const width of widths)
        for (const ship of ships) {
          const { title } = head(width, undefined, undefined, undefined, { ...longest, ship });
          const where = `${ship} at ${width} px in ${window} px`;
          expect(title, where).toBeGreaterThanOrEqual(88);
          const bar = host.querySelector(".tile-head");
          expect(bar?.scrollWidth, where).toBe(bar?.clientWidth);
          expect(shown(".tile-counts"), where).toBe(width >= 390);
          if (ship !== null) {
            const from = ship === "offer" ? 470 : 570;
            expect(shown(".tile-ship"), where).toBe(width >= from);
          }
        }
    }
    // Where they have no room the menu has them, in the same figures.
    head(340, undefined, undefined, undefined, { ...longest, ship: null });
    await page.getByRole("button", { name: "Thread Menu" }).click();
    await expect
      .element(page.getByRole("menuitem", { name: "Changes, +12,345 \u221212,345" }))
      .toBeVisible();
  });

  it("ends 16 px before the edge of its tile, however wide", async () => {
    for (const width of [340, 500, 760, 1000, 1176, 1656]) {
      head(width);
      const line =
        host.querySelector(".tile-head > :last-child")?.getBoundingClientRect().right ?? 0;
      const edge = host.querySelector(".tile")?.getBoundingClientRect().right ?? 0;
      expect(edge - line, `${width} px`).toBeGreaterThanOrEqual(16);
    }
    await page.viewport(390, 844);
    head(390);
    // What is drawn of the menu's button. The rest of it is a clear border, there to be pressed.
    const button = host.querySelector(".tile-head > :last-child");
    if (button === null) throw new Error("No menu");
    const { right } = button.getBoundingClientRect();
    expect(right - Number.parseFloat(getComputedStyle(button).borderRightWidth)).toBe(374);
  });

  it("cuts the branch once and keeps its end, before the title gives a letter", async () => {
    await document.fonts.ready;
    const wide = head(1000, "Segments");
    expect(wide.shown).toEqual(["title", "tile-runs", "tile-tier", "tile-branch"]);
    expect(wide.whole).toBe(true);
    expect(wide.branch).toBeGreaterThan(200);
    expect(wide.branch).toBeLessThanOrEqual(220);
    const [start, end] = [...host.querySelectorAll("code span")];
    expect(start?.scrollWidth).toBeGreaterThan(start?.clientWidth ?? 0);
    expect(end).toHaveTextContent("-e6ca609c");
    expect(end?.scrollWidth).toBe(end?.clientWidth);
    // Less room: the branch is shorter or gone, never under 12 letters, and the title is whole.
    for (const width of [900, 860, 840, 820, 800, 780, 760]) {
      const { whole, branch } = head(width, "Rewrite The Old Segments Of November");
      expect(whole).toBe(true);
      expect(branch === 0 || branch >= 86).toBe(true);
    }
    expect(head(730, "Rewrite The Old Segments Of November And Compare").branch).toBe(0);
  });

  it("keeps 12 letters of the title whatever stands beside it", async () => {
    await document.fonts.ready;
    await page.viewport(1280, 800);
    for (let width = 700; width >= 300; width -= 20) {
      expect(head(width).title, `${width} px`).toBeGreaterThanOrEqual(88);
    }
    expect(head(500).shown).toEqual(["title", "tile-runs", "tile-tier", "tile-branch"].slice(0, 3));
    expect(head(440).shown).toEqual(["title", "tile-runs"]);
    expect(head(300).shown).toEqual(["title"]);
  });
});

describe("the title of a view", () => {
  // What is left of a window of 1024, 1440 and 1920 beside the rail.
  it.each([760, 1176, 1656])(
    "stands where a thread's stands, in its size, at %i",
    async (width) => {
      await page.viewport(1920, 900);
      draw(
        <>
          <main className="tile" style={{ width }}>
            <header className="tile-head">
              <div className="tile-line">
                <h1>Dock</h1>
              </div>
            </header>
          </main>
          <ViewDoorsContext value={{ back() {}, openThread() {}, openStep() {}, newThread() {} }}>
            <main className="view" style={{ width }}>
              <PageHeader title="Tools" />
            </main>
          </ViewDoorsContext>
        </>,
      );
      const [thread, view] = [...host.querySelectorAll("h1")].map((title) => {
        const { fontSize, fontWeight, lineHeight } = getComputedStyle(title);
        return { x: title.getBoundingClientRect().x, fontSize, fontWeight, lineHeight };
      });
      expect(view).toEqual(thread);
    },
  );

  // A window of one column, its height, and that of the head: it keeps the room of the line about the server.
  it.each([
    [700, 900, 62],
    [599, 900, 62],
    [390, 844, 62],
    [700, 560, 48],
    [340, 844, 48],
  ])(
    "stands beside the way back as a thread's does, in a window of %i by %i",
    async (width, height, high) => {
      await page.viewport(width, height);
      draw(
        <>
          <main className="tile" style={{ width }}>
            <header className="tile-head">
              <button type="button" className="quiet back">
                Back
              </button>
              <div className="tile-line">
                <h1>Dock</h1>
              </div>
            </header>
          </main>
          <ViewDoorsContext value={{ back() {}, openThread() {}, openStep() {}, newThread() {} }}>
            <main className="view" style={{ width }}>
              <PageHeader title="Tools" />
            </main>
          </ViewDoorsContext>
        </>,
      );
      const [thread, view] = [...host.querySelectorAll("header")].map((head) => {
        const { y, height: tall } = head.getBoundingClientRect();
        const title = head.querySelector("h1")?.getBoundingClientRect();
        const back = head.querySelector("button")?.getBoundingClientRect();
        return {
          tall,
          x: title?.x,
          y: (title?.y ?? 0) - y,
          back: [back?.x, back?.width, back?.height],
        };
      });
      expect(view).toEqual(thread);
      expect(view?.tall).toBe(high);
    },
  );

  // The window, what is left of it for the page, and where the text begins.
  it.each([
    [1024, 760, 76],
    [800, 536, 44],
    [700, 700, 76],
    [599, 599, 28],
    [390, 390, 28],
  ])(
    "begins the body of a page on one axis in a tile and in a view, at %i",
    async (viewport, width, axis) => {
      await page.viewport(viewport, 900);
      draw(
        ["tile", "view"].map((place) => (
          <main key={place} className={place} style={{ width }}>
            <div className="page-body">
              <p>Nothing Is Waiting On You</p>
            </div>
          </main>
        )),
      );
      const begins = [...host.querySelectorAll("p")].map(
        (words) => words.getBoundingClientRect().x - host.getBoundingClientRect().x,
      );
      expect(begins).toEqual([axis, axis]);
    },
  );
});
