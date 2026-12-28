import { act, render } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { Activity } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ShellColors } from "#components/shell/ShellColors";
import { type ColorTheme, colorThemeAtom, lightSchemeAtom } from "#store/color-theme";

const { documentElement: root } = document;

/** The page's `theme-color`, and the ground tokens.css would give each theme. */
function bars(): HTMLMetaElement {
  document.head.insertAdjacentHTML(
    "beforeend",
    `<meta name="theme-color" content="classic"><style>
      [data-theme="dark"] { --color-void: night }
      [data-theme="light"] { --color-void: day }
    </style>`,
  );
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) throw new Error("no theme-color");
  return meta;
}

afterEach(() => document.head.replaceChildren());

describe("ShellColors", () => {
  it("tells the browser's bars the ground, by day, by night and after it", () => {
    const store = createStore();
    const meta = bars();
    const { unmount } = render(
      <Provider store={store}>
        <ShellColors />
      </Provider>,
    );
    act(() => store.set(colorThemeAtom, "light"));
    expect(meta).toHaveAttribute("content", "day");
    act(() => store.set(colorThemeAtom, "dark"));
    expect(meta).toHaveAttribute("content", "night");
    unmount();
    expect(meta).toHaveAttribute("content", "classic");
  });

  it.each<[ColorTheme, boolean, string]>([
    ["system", false, "dark"],
    ["system", true, "light"],
    ["dark", true, "dark"],
    ["light", false, "light"],
  ])("%s, with a system that is light: %s, is %s", (theme, light, shown) => {
    const store = createStore();
    store.set(colorThemeAtom, theme);
    render(
      <Provider store={store}>
        <ShellColors />
      </Provider>,
    );
    act(() => store.set(lightSchemeAtom, light));
    expect(root).toHaveAttribute("data-shell");
    expect(root).toHaveAttribute("data-theme", shown);
  });

  it("leaves nothing behind when the frame is hidden", () => {
    const frame = (mode: "visible" | "hidden") => (
      <Provider store={createStore()}>
        <Activity mode={mode}>
          <ShellColors />
        </Activity>
      </Provider>
    );
    const { rerender } = render(frame("visible"));
    expect(root).toHaveAttribute("data-shell");
    rerender(frame("hidden"));
    expect(root).not.toHaveAttribute("data-shell");
    expect(root).not.toHaveAttribute("data-theme");
  });
});
