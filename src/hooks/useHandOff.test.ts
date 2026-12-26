import { afterEach, expect, it, vi } from "vitest";
import { focusTile } from "#hooks/useHandOff";

afterEach(() => document.body.replaceChildren());

it.each([
  ["a mouse", false, "textarea"],
  ["a finger, which would raise a keyboard over the thread", true, '[role="log"]'],
])("gives the focus of a tile, by %s", (_, coarse, to) => {
  vi.stubGlobal("matchMedia", () => ({ matches: coarse }));
  document.body.innerHTML =
    '<main data-tile="a"><div role="log" tabindex="0"></div><button>Deny</button><textarea></textarea></main>';
  focusTile(document.querySelector("button"));
  expect(document.activeElement).toBe(document.querySelector(to));
});
