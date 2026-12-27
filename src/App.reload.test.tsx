import { act, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { expect, it, vi } from "vitest";
import { App } from "./App.tsx";

// What a window that was left with the threads draws until their chunk is there. The frames
// themselves and the app-wide subscriptions are out of scope.
const chunk = vi.hoisted(() => Promise.withResolvers<void>());
vi.mock(import("#lib/event-bus"), async (original) => ({
  ...(await original()),
  connectEventBus: async () => () => {},
}));
vi.mock(import("#components/command/CommandPalette"), () => ({ CommandPalette: () => <></> }));
vi.mock(import("#components/layout/AppShell"), () => ({
  AppShell: () => <input aria-label="Classic Draft" />,
}));
vi.mock(import("#components/shell/ThreadShell"), async () => {
  await chunk.promise;
  return { ThreadShell: () => <input aria-label="Thread Draft" /> };
});
vi.mock(import("#components/metrics/PerformanceOverlay"), () => ({
  PerformanceOverlay: () => null,
}));
vi.mock(import("#hooks/useMetrics"), () => ({ useMetrics: () => {} }) as never);
vi.mock(import("#hooks/useAlerts"), () => ({ useAlerts: () => {} }) as never);
vi.mock(import("#hooks/useSettingsBridge"), () => ({ useSettingsBridge: () => {} }) as never);
vi.mock(import("#hooks/useWorkerEvents"), () => ({ useWorkerEvents: () => {} }));
vi.mock(import("#lib/idle"), () => ({ onIdle: () => () => {} }));

it("opens with the threads where they were open, and shows neither the classic view nor its dark ground first", async () => {
  localStorage.setItem("swarm:ui:threads", "true");
  localStorage.setItem("swarm:ui:color-theme", '"light"');
  const isClassicShown = (): boolean => {
    const draft = screen.queryByLabelText("Classic Draft");
    return draft !== null && draft.closest('[style*="display: none"]') === null;
  };
  render(
    <Provider store={createStore()}>
      <App />
    </Provider>,
  );
  expect(isClassicShown()).toBe(false);
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  await act(async () => chunk.resolve());
  expect(await screen.findByLabelText("Thread Draft")).toBeVisible();
  expect(isClassicShown()).toBe(false);
});
