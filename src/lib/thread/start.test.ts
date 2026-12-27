// What the frame starts once for a window: that each part of it is there, which the frame's own suites leave out.

import { expect, it, vi } from "vitest";
import { startThreads } from "#lib/thread/start";
import { useBeginnings } from "#store/beginnings";
import { useThreadFacts } from "#store/thread-facts";
import { useWorkerStore } from "#store/workers";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  readConfig: vi.fn(async () => null),
  writeConfig: vi.fn(async () => undefined),
}));

it("keeps what the list said of a worker that leaves it, and reads what was put away", async () => {
  startThreads();
  await vi.waitFor(() => expect(useThreadFacts.getState().status).toBe("ready"));
  const { addWorker, removeWorker } = useWorkerStore.getState();
  addWorker({ id: "w", name: "Tides", state: "running", startedAt: "2026-12-24T12:00:00Z" });
  removeWorker("w");
  expect(useBeginnings.getState().threads.get("w")).toMatchObject({ name: "Tides" });
});
