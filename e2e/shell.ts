import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { expect, SwarmApp } from "./fixtures.ts";
import { type DomainEventFrame, emitEvents, installTauriIpc, ipcCalls } from "./tauri-ipc.ts";

/** When the fixture is looked at: `NOW` of `src/test/threads-fixture.ts`, which only Vite can load. */
const SEEN_AT = 1_798_117_260_000;
const FIXTURE = new URL("../src/test/threads-fixture.ndjson", import.meta.url);

/** The fixture's log, moved so that it is looked at now. */
function threadLog(): DomainEventFrame[] {
  const by = Date.now() - SEEN_AT;
  return readFileSync(FIXTURE, "utf8")
    .trimEnd()
    .split("\n")
    .map((row) => {
      const event: DomainEventFrame = JSON.parse(row);
      return { ...event, ts: event.ts + by };
    });
}

const LIVE = [
  "Backfill Old Segments",
  "Search Index",
  "Offline Tide Tables",
  "High Water Is Six Minutes Early At Gull Point",
  "New Thread",
] as const;

/** The thread that waits for an answer. */
export const ASKING = "Backfill Old Segments";

export const allow = (scope: Locator) => scope.getByRole("button", { name: "Allow Once" });
export const command = (scope: Locator) =>
  scope.getByRole("region", { name: /^The Exact Command/ });
/** Brings the last line of what is asked for into sight, whichever part of the card scrolls. */
export async function showEnd(scope: Locator): Promise<void> {
  // The first line has its half second as Deny has, give or take a frame: without it Allow stays held.
  const deny = scope.getByRole("button", { name: "Deny" });
  await expect(deny).not.toHaveAttribute("aria-disabled", "true");
  await scope.page().waitForTimeout(100);
  await command(scope).evaluate((well) =>
    well.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "instant" }),
  );
}

/**
 * Whether Allow answers a press now, and whether the last line of what it
 * allows is on the glass: at both ends of its last row and in its middle, what
 * a pointer would hit there is the command.
 */
export const glass = (scope: Locator) =>
  command(scope).evaluate((well) => {
    const [line] = [...well.querySelectorAll(".exact-line")].slice(-1);
    if (line === undefined) throw new Error("No command");
    const { left, right, bottom } = line.getBoundingClientRect();
    const row = Number.parseFloat(getComputedStyle(well).lineHeight);
    const live = [...document.querySelectorAll("[data-ask] button")].some(
      (button) =>
        button.textContent === "Allow Once" && button.getAttribute("aria-disabled") === "false",
    );
    const read = [left + 1, (left + right) / 2, right - 1].every((x) =>
      [bottom - row + 1, bottom - 1].every((y) => well.contains(document.elementFromPoint(x, y))),
    );
    return { live, read };
  });

export interface Shell {
  readonly app: SwarmApp;
  readonly rail: Locator;
  /** The one open tile. */
  readonly tile: Locator;
  readonly idOf: (name: (typeof LIVE)[number]) => string;
  /** The newest seq of the log, for events that come after it. */
  readonly lastSeq: number;
  /** Opens a thread from its row. */
  open(name: string): Promise<void>;
  /** Opens a page beside the threads from the palette, and gives its `<main>`. */
  view(title: string): Promise<Locator>;
  /** Back to the classic view. */
  leave(): Promise<void>;
  enter(): Promise<void>;
}

/** The desktop bundle with the design's threads behind it, and Threads on screen. */
export async function openShell(
  page: Page,
  {
    replies = {},
    asks,
    more = [],
  }: {
    readonly replies?: Readonly<Record<string, unknown>>;
    /** What the question asks for in place of the fixture's command. */
    readonly asks?:
      | { readonly tool: string; readonly input: Readonly<Record<string, unknown>> }
      | undefined;
    /** Events that the log holds after the fixture's own; their `seq` and `ts` are given here. */
    readonly more?: readonly Pick<DomainEventFrame, "type" | "payload">[];
  } = {},
): Promise<Shell> {
  const log = threadLog();
  const newest = log.at(-1)?.seq ?? 0;
  log.push(
    ...more.map((event, i) => ({ ...event, seq: newest + 1 + i, ts: Date.now() - 60_000 + i })),
  );
  const ids = new Map(
    log.flatMap(({ type, payload: { name, workerId } }) =>
      type === "worker_spawned" ? [[String(name), String(workerId)] as const] : [],
    ),
  );
  const idOf = (name: string): string => {
    const id = ids.get(name);
    if (id === undefined) throw new Error(`The fixture has no thread "${name}"`);
    return id;
  };
  const workers = LIVE.map((name) => ({
    id: idOf(name),
    name,
    state: "running",
    pid: 4000,
    startedAt: 1_762_761_600,
    worktreePath: null,
    branch: null,
  }));
  const last = (type: string): DomainEventFrame => {
    const event = log.findLast(
      ({ type: is, payload: { workerId } }) => is === type && workerId === idOf(ASKING),
    );
    if (event === undefined) throw new Error(`The fixture has no ${type} of "${ASKING}"`);
    return event;
  };
  const started = last("agent_session_started");
  const asked = last("agent_permission_request");
  const lastSeq = (log.at(-1)?.seq ?? 0) + 2;
  // The server lists the session as it is before it asks.
  const { turnId } = asked.payload;
  const start = { ...started.payload, trustTier: "standard" };
  const session = {
    ...start,
    startedAtMs: started.ts,
    turn: { turnId, startedAtMs: asked.ts, cancelling: false },
    openPermissions: [],
  };
  const sessions = {
    asOfSeq: lastSeq - 1,
    turns: { limit: 3, running: 1, queued: 0 },
    sessions: [session],
  };
  await installTauriIpc(page, {
    replies: { list_workers: workers, list_agent_sessions: sessions, ...replies },
    log: log.filter((event) => event !== asked),
  });
  const app = new SwarmApp(page);
  await app.open();
  // Threads reads the log. The classic chat does not: at a first start the event bus asks for no
  // past events, and a chat knows its session and its question only from live ones. So these two
  // arrive while the app looks on, and are asked just now, so that no time runs out in a test.
  await expect
    .poll(() => ipcCalls(page, "plugin:event|listen"))
    .toContainEqual(expect.objectContaining({ event: "swarm://events" }));
  await emitEvents(page, [
    { ...started, seq: lastSeq - 1, ts: Date.now(), payload: start },
    { ...asked, seq: lastSeq, ts: Date.now(), payload: { ...asked.payload, ...asks } },
  ]);
  const rail = page.getByRole("navigation", { name: "Threads" });
  const tile = page.locator("[data-tile]");
  const enter = async (): Promise<void> => {
    await app.nav.getByRole("button", { name: "Threads" }).click();
    await expect(rail.getByRole("heading", { name: "Needs You" })).toBeVisible();
  };
  await enter();
  return {
    app,
    rail,
    tile,
    idOf,
    lastSeq,
    enter,
    async open(name) {
      // By its row: the rail has a button that is called "New Thread" too.
      await rail.locator("[data-thread]").filter({ hasText: name }).click();
      await expect(tile.getByRole("heading", { level: 1, name })).toBeVisible();
    },
    async view(title) {
      const palette = await app.openPalette();
      await palette.getByRole("option", { name: `Open ${title}`, exact: true }).click();
      const view = page.getByRole("main", { name: title, exact: true });
      await expect(view.getByRole("heading", { level: 1, name: title })).toBeVisible();
      return view;
    },
    async leave() {
      await rail.getByRole("button", { name: "Classic View" }).click();
      await expect(app.nav).toBeVisible();
    },
  };
}
