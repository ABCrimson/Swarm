import { act, render } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { Activity } from "react";
import { describe, expect, it } from "vitest";
import { useColorTheme } from "#hooks/useColorTheme";
import { type ColorTheme, colorThemeAtom, lightSchemeAtom } from "#store/color-theme";

function Frame(): null {
  useColorTheme();
  return null;
}

const { documentElement: root } = document;

describe("useColorTheme", () => {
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
        <Frame />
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
          <Frame />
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
