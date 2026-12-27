import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { startTransition } from "react";
import { expect, it, vi } from "vitest";
import { currentPageAtom } from "#store/ui";
import { App } from "./App.tsx";

// Which of the two frames is on screen, what the other keeps, and where the
// focus goes. The frames themselves and the app-wide subscriptions are out of
// scope.
const chunk = vi.hoisted(() => Promise.withResolvers<void>());
const broken = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/event-bus"), async (original) => ({
  ...(await original()),
  connectEventBus: async () => () => {},
}));
vi.mock(import("#components/command/CommandPalette"), () => ({
  CommandPalette: () => <output>Palette</output>,
}));
vi.mock(import("#components/layout/AppShell"), () => ({
  AppShell: () => (
    <>
      <nav aria-label="Page Navigation">
        <button type="button">Dashboard</button>
        <button type="button" aria-current="page">
          Workers
        </button>
      </nav>
      <input aria-label="Classic Draft" />
    </>
  ),
}));
vi.mock(import("#components/shell/ThreadShell"), async () => {
  await chunk.promise;
  return {
    ThreadShell: () => {
      if (broken.on) throw new Error("No Threads");
      return (
        <div data-frame="threads">
          <input aria-label="Thread Draft" />
        </div>
      );
    },
  };
});
vi.mock(import("#components/metrics/PerformanceOverlay"), () => ({
  PerformanceOverlay: () => null,
}));
vi.mock(import("#hooks/useMetrics"), () => ({ useMetrics: () => {} }) as never);
vi.mock(import("#hooks/useAlerts"), () => ({ useAlerts: () => {} }) as never);
vi.mock(import("#hooks/useSettingsBridge"), () => ({ useSettingsBridge: () => {} }) as never);
vi.mock(import("#hooks/useWorkerEvents"), () => ({ useWorkerEvents: () => {} }));
vi.mock(import("#lib/idle"), () => ({ onIdle: () => () => {} }));

it("shows one frame at a time and keeps what was typed in the other", async () => {
  const user = userEvent.setup();
  const store = createStore();
  render(
    <Provider store={store}>
      <App />
    </Provider>,
  );
  const classic = screen.getByLabelText("Classic Draft");
  // Its chunk is not asked for before the first visit.
  expect(screen.queryByLabelText("Thread Draft")).toBeNull();
  await user.type(classic, "Half a thought");

  // The view that was there stays while the chunk of the other is on its way.
  await act(async () => startTransition(() => store.set(currentPageAtom, "threads")));
  expect(classic).toBeVisible();
  await act(async () => chunk.resolve());
  const threads = await screen.findByLabelText("Thread Draft");
  expect(threads).toBeVisible();
  expect(classic).not.toBeVisible();
  expect(screen.getByText("Palette")).toBeVisible();
  await user.type(threads, "Another");

  await act(async () => store.set(currentPageAtom, "workers"));
  expect(classic).toBeVisible();
  expect(classic).toHaveValue("Half a thought");
  expect(threads).not.toBeVisible();
  expect(threads).toHaveValue("Another");
  // What had the focus is hidden with its frame.
  expect(screen.getByRole("button", { name: "Workers" })).toHaveFocus();
});

it("leads back from threads that cannot be drawn", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  broken.on = true;
  chunk.resolve();
  const store = createStore();
  store.set(currentPageAtom, "workers");
  render(
    <Provider store={store}>
      <App />
    </Provider>,
  );
  await act(async () => startTransition(() => store.set(currentPageAtom, "threads")));

  expect(await screen.findByRole("alert")).toHaveTextContent("No Threads");
  const back = screen.getByRole("button", { name: "Classic View" });
  expect(back).toHaveFocus();
  await userEvent.setup().click(back);
  expect(store.get(currentPageAtom)).toBe("workers");
  expect(screen.getByLabelText("Classic Draft")).toBeVisible();
  expect(screen.getByRole("button", { name: "Workers" })).toHaveFocus();
});
