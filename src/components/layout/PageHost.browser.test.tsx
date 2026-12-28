// The pages of the classic frame as an engine draws them: the frame lies over
// a field of particles, on which no page is to be read.

import "#test/browser-styles";
import { createStore, Provider } from "jotai";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { PageHost } from "#components/layout/PageHost";
import { hasCapability } from "#lib/tauri";
import { type ClassicPage, currentPageAtom } from "#store/ui";
import { token } from "#test/contrast";

vi.mock(import("#lib/tauri"), { spy: true });

let root: Root | undefined;
const host = document.createElement("div");

beforeEach(async () => {
  // A browser without a server: no page reads anything.
  vi.mocked(hasCapability).mockReturnValue(false);
  await page.viewport(1220, 800);
  host.style.cssText = "position:relative;height:100vh";
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  root?.unmount();
  host.remove();
});

// Workers has the panes of the classic view, each with its own ground.
it.each([
  "dashboard",
  "recorder",
  "sessions",
  "metrics",
  "logs",
  "tools",
  "workspace",
  "settings",
] satisfies ClassicPage[])(
  "lays %s on a plain ground, its head and its body with it",
  async (id) => {
    const store = createStore();
    store.set(currentPageAtom, id);
    root?.render(
      <Provider store={store}>
        <PageHost />
      </Provider>,
    );
    await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
    const box = host.querySelector(`[data-page="${id}"]`);
    const ground = box?.firstElementChild;
    if (!(box && ground)) throw new Error("No Page");
    expect(getComputedStyle(ground).backgroundColor).toBe(token("void"));
    // It is under all of the page.
    expect(ground.getBoundingClientRect()).toEqual(box.getBoundingClientRect());
  },
);
