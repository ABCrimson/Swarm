// One row by itself: when it asks for its name, and what a field of its title saves.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RailRow, TitleField } from "#components/shell/RailRow";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useBeginnings } from "#store/beginnings";
import { installIntersectionObserver } from "#test/intersection-observer";

const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));
// A row asks once the shared log is read.
vi.mock(import("#lib/recorder/feed"), async (original) => ({
  ...(await original()),
  feedOf: () => ({ getState: (): FeedState => READY, subscribe: () => () => {} }) as never,
}));
const READY: FeedState = {
  status: "ready",
  error: null,
  recording: foldLog([]),
  earlier: { seq: 1, at: 1 },
  loadingEarlier: false,
  earlierError: null,
};

const row = (id: string, titleFrom: ThreadRow["titleFrom"]): ThreadRow => ({
  id,
  title: "Older Thread",
  titleFrom,
  kind: "agent",
  status: { kind: "ended", since: 0 },
  unheard: false,
  family: "ended",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  branch: null,
  inHome: false,
  baseCommit: null,
  provider: null,
  model: null,
  tier: null,
  open: false,
  lastSeq: 7,
  lastAt: 0,
  facts: NO_FACTS,
});

beforeEach(() => {
  installIntersectionObserver({ intersecting: true });
  invoke.mockReset();
  invoke.mockImplementation(async (_, { workerId }) => ({
    events: [{ seq: 1, ts: 1, type: "worker_spawned", payload: { workerId, name: "Tides" } }],
    nextBefore: null,
    asOfSeq: 9,
  }));
});

describe("RailRow", () => {
  it("asks the log for its name where nothing that is loaded has it, and only there", async () => {
    const line = (one: ThreadRow) => (
      <RailRow
        key={one.id}
        row={one}
        age=""
        current={false}
        tabbable
        unread={false}
        onOpen={vi.fn()}
      />
    );
    // The row loads it, and a busy machine takes its time for that.
    await import("#lib/thread/names");
    render(<ul>{[row("told", "worker"), row("old", "log")].map(line)}</ul>);
    await waitFor(() => expect(useBeginnings.getState().threads.get("old")?.name).toBe("Tides"));
    expect(invoke.mock.calls).toEqual([
      ["worker_events", { workerId: "old", types: ["worker_spawned"] }],
    ]);
  });
});

describe("TitleField", () => {
  const field = () => screen.getByRole("textbox", { name: "Title" });

  it.each([
    ["Enter", "{Enter}", true],
    ["a press elsewhere", "{Tab}", false],
  ])(
    "changes nothing by %s where nothing was typed and the name came meanwhile",
    async (_, keys, stay) => {
      const user = userEvent.setup();
      const onDone = vi.fn();
      const { rerender } = render(<TitleField title="Older Thread" onDone={onDone} />);
      rerender(<TitleField title="Tides" onDone={onDone} />);
      expect(field()).toHaveValue("Older Thread");
      await user.keyboard(keys);
      expect(onDone.mock.calls).toEqual([[null, stay]]);
    },
  );

  it("saves what was typed, also when it is the name that came meanwhile", async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    const { rerender } = render(<TitleField title="Older Thread" onDone={onDone} />);
    rerender(<TitleField title="Tides" onDone={onDone} />);
    await user.keyboard("Tides{Enter}");
    expect(onDone.mock.calls).toEqual([["Tides", true]]);
  });
});
