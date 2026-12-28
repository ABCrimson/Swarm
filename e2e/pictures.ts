/**
 * The pictures of the app on the docs site's front page and in the README:
 * `pnpm build && pnpm pictures` takes them all, `pnpm pictures hero list` the
 * scenes it names.
 *
 * They are the built desktop bundle (`dist/`) over the e2e specs' stand-in
 * shell, with the log the thread tests run on and the clock set to the thread's
 * own times: a picture shows what the app shows, and nothing is drawn. Each
 * scene is taken by day and by night at double density and written lossless to
 * `site/img/<scene>-<light|dark>.webp`. It needs ImageMagick 7 (`magick`) on PATH.
 *
 * The page says how things stand in a picture ("two agents ask"), and its notes
 * stand level with a row of it (`.notes` in `site/site.css`), so look at the page
 * after a run.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { argv } from "node:process";
import { type Browser, chromium, expect, type Page } from "@playwright/test";
import { preview } from "vite";
import { type DomainEventFrame, emitEvents, installTauriIpc } from "./tauri-ipc.ts";

const PORT = 4346;
const root = join(import.meta.dirname, "..");
const out = join(root, "site/img");
const fixture = join(root, "src/test/threads-fixture");

const log = readFileSync(`${fixture}.ndjson`, "utf8")
  .trimEnd()
  .split("\n")
  .map((row): DomainEventFrame => JSON.parse(row));
/** The workers with a running process: `alive` in threads-fixture.ts, which only Vite can load. */
const alive = new Set(
  Array.from(
    readFileSync(`${fixture}.ts`, "utf8").matchAll(
      /id: "([^"]+)",\s+status: "\w+",\s+alive: true/g,
    ),
    ([, id]) => id,
  ),
);

/** When the fixture is looked at: `NOW` of threads-fixture.ts, 07:01 on December 24, 2026 in Chicago. */
const NOW = 1_798_117_260_000;
/** A time of that morning. */
const at = (hour: number, minute: number, second: number): number =>
  Date.UTC(2026, 11, 24, hour + 6, minute, second);

const TOLD = "High Water Is Six Minutes Early At Gull Point";
const spawned = log.find(
  ({ type, payload }) => type === "worker_spawned" && payload["name"] === TOLD,
);
const first = log.find(
  ({ type, payload }) =>
    type === "agent_turn_requested" && payload["workerId"] === spawned?.payload["workerId"],
);

interface Scene {
  readonly width: number;
  readonly height: number;
  /** The part of the window that is taken; all of it without one. */
  readonly part?: { readonly x: number; readonly y?: number; readonly width: number };
  readonly when?: number;
  /** The thread that is opened. */
  readonly thread?: string;
  /** Whether that thread's question is still open: it is asked while the app looks on. */
  readonly asks?: true;
  /** Fills in New Thread with the first message of the thread that is told. */
  readonly begins?: true;
}

/** The thread beside the list, from the place of its line; on a phone, from the same place. */
const thread = { x: 268, width: 700 };
const phone = { x: 4, width: 386 };
const TIDES = "Offline Tide Tables";

const SCENES: Readonly<Record<string, Scene>> = {
  // The heights of these three are those at which the thread begins with a whole row.
  hero: { width: 1108, height: 788, thread: TIDES },
  "hero-mid": { width: 800, height: 652, thread: TIDES },
  "hero-phone": { width: 390, height: 744, part: phone, thread: TIDES },
  new: { width: 968, height: 560, part: { ...thread, y: 44 }, when: at(5, 18, 40), begins: true },
  "new-phone": { width: 390, height: 760, part: phone, when: at(5, 18, 40), begins: true },
  ask: {
    width: 968,
    height: 636,
    part: thread,
    when: at(5, 20, 50),
    thread: TOLD,
    asks: true,
  },
  "ask-phone": {
    width: 390,
    height: 740,
    part: phone,
    when: at(5, 20, 50),
    thread: TOLD,
    asks: true,
  },
  work: { width: 968, height: 878, part: thread, when: at(5, 30, 20), thread: TOLD },
  "work-phone": { width: 390, height: 806, part: phone, when: at(5, 30, 20), thread: TOLD },
  // While its last command runs: the hour at which another thread asks.
  list: { width: 968, height: 864, part: { x: 0, width: 264 }, when: at(5, 44, 0) },
  "list-phone": { width: 346, height: 856, when: at(5, 44, 0) },
  done: { width: 968, height: 560, part: thread, when: at(6, 9, 0), thread: TOLD },
  "done-phone": { width: 390, height: 640, part: phone, when: at(6, 9, 0), thread: TOLD },
};

/** The app as it stood at the scene's time, with the scene on screen. */
async function open(browser: Browser, scene: Scene, colorScheme: "light" | "dark"): Promise<Page> {
  const { width, height, when = NOW } = scene;
  const context = await browser.newContext({
    baseURL: `http://localhost:${PORT}`,
    viewport: { width, height },
    deviceScaleFactor: 2,
    colorScheme,
    reducedMotion: "reduce",
    timezoneId: "America/Chicago",
    locale: "en-US",
  });
  const page = await context.newPage();
  await page.clock.install({ time: when });

  const past = log.filter(({ ts }) => ts <= when);
  const workers = past.flatMap(({ type, payload: { workerId, name } }) =>
    type === "worker_spawned" && alive.has(String(workerId))
      ? [
          {
            id: workerId,
            name,
            state: "running",
            pid: 4000,
            startedAt: 1_762_761_600,
            worktreePath: null,
            branch: null,
          },
        ]
      : [],
  );
  const last = (type: string): DomainEventFrame => {
    const id = workers.find(({ name }) => name === scene.thread)?.id;
    const event = past.findLast((is) => is.type === type && is.payload["workerId"] === id);
    if (event === undefined) throw new Error(`The fixture has no ${type} of "${scene.thread}"`);
    return event;
  };
  const start = scene.asks && last("agent_session_started");
  const asked = scene.asks && last("agent_permission_request");
  const seq = (past.at(-1)?.seq ?? 0) + 1;
  await installTauriIpc(page, {
    log: past.filter((event) => event !== asked),
    replies: {
      list_workers: workers,
      list_agent_sessions: {
        asOfSeq: seq,
        turns: { limit: 6, running: 4, queued: 0 },
        sessions:
          start && asked
            ? [
                {
                  ...start.payload,
                  startedAtMs: start.ts,
                  turn: {
                    turnId: asked.payload["turnId"],
                    startedAtMs: asked.ts,
                    cancelling: false,
                  },
                  openPermissions: [],
                },
              ]
            : [],
      },
      agent_probe: { available: true, version: "0.181.0" },
      validate_repo_root: "/home/dev/src/almanac",
    },
  });
  await page.goto("/");
  await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
  if (start && asked) {
    await emitEvents(page, [
      { ...start, seq },
      { ...asked, seq: seq + 1 },
    ]);
  }
  await page
    .getByRole("navigation", { name: "Page Navigation" })
    .getByRole("button", { name: "Threads" })
    .click();
  const rail = page.getByRole("navigation", { name: "Threads" });
  await expect(rail.locator("[data-thread]").first()).toBeAttached();
  if (scene.thread !== undefined) {
    await rail.locator("[data-thread]").filter({ hasText: scene.thread }).click();
    await expect(page.locator("[data-tile]").getByRole("heading", { level: 1 })).toHaveText(
      scene.thread,
    );
  }
  if (scene.begins) {
    await rail
      .getByRole("button", { name: /^New Thread/ })
      .first()
      .click();
    const form = page.locator(".new-thread");
    await form.getByText("Codex", { exact: true }).click();
    await form.locator("select").first().selectOption({ label: "almanac" });
    await form.getByRole("textbox").first().fill(String(first?.payload["prompt"]));
    await expect(form.getByText("Codex 0.181.0")).toBeVisible();
  }
  return page;
}

/** Lossless WebP. ImageMagick writes it: Chromium's own encoder makes the same picture six times as large. */
const writeWebp = (png: Buffer, path: string): void => {
  const lossless = ["-define", "webp:lossless=true", "-define", "webp:method=6"];
  execFileSync("magick", ["png:-", "-strip", ...lossless, `webp:${path}`], { input: png });
};

const names = argv.length > 2 ? argv.slice(2) : Object.keys(SCENES);
const server = await preview({ root, preview: { port: PORT, strictPort: true, open: false } });
const browser = await chromium.launch();
try {
  mkdirSync(out, { recursive: true });
  for (const name of names) {
    const scene = SCENES[name];
    if (scene === undefined) {
      throw new Error(`No scene "${name}". There are: ${Object.keys(SCENES).join(", ")}`);
    }
    for (const scheme of ["light", "dark"] as const) {
      const page = await open(browser, scene, scheme);
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        document.querySelector(".rail-list")?.scrollTo(0, 0);
      });
      await page.mouse.move(scene.width - 60, 3);
      // The clock is a stand-in that runs on: the list settles and the held buttons wake.
      await page.waitForTimeout(900);
      const { x = 0, y = 0, width = scene.width } = scene.part ?? {};
      const png = await page.screenshot({ clip: { x, y, width, height: scene.height - y } });
      const file = join(out, `${name}-${scheme}.webp`);
      writeWebp(png, file);
      console.log(`${name}-${scheme} ${width} x ${scene.height - y}, ${statSync(file).size} bytes`);
      await page.context().close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
