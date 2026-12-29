import { render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { focusTile, useHandOff } from "#hooks/useHandOff";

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

function Question(): React.ReactNode {
  const ref = useRef<HTMLElement>(null);
  useHandOff(ref);
  return (
    <section ref={ref} data-ask="">
      <textarea aria-label="Why Not" />
      <button type="button">Deny</button>
    </section>
  );
}

const tile = (asks: boolean) => (
  <main data-tile="a">
    <div role="log" />
    {asks && <Question />}
    <textarea aria-label="Message" />
  </main>
);

it("never takes the text box of a question for the message box", () => {
  const { getByRole } = render(tile(true));
  focusTile(getByRole("button"));
  expect(getByRole("textbox", { name: "Message" })).toHaveFocus();
});

it.each([
  ["a button", "button", "textbox"],
  // The rest of the sentence would stand in a message, and its Enter would send it.
  ["a text box that somebody types in", "textarea", "log"],
])("hands on the focus of %s of a question that leaves", (_, from, to) => {
  const { container, getByRole, rerender } = render(tile(true));
  getByRole("log").tabIndex = 0;
  container.querySelector<HTMLElement>(`[data-ask] ${from}`)?.focus();
  rerender(tile(false));
  expect(getByRole(to)).toHaveFocus();
});

it("gives the focus of a text box in a panel to its tab, where no letter that follows does anything", () => {
  const panel = (asks: boolean) => (
    <main data-tile="a">
      <div role="log" />
      <aside className="panel">
        <button type="button" role="tab" aria-selected>
          Changes
        </button>
        {asks && <Question />}
      </aside>
    </main>
  );
  const { getByRole, rerender } = render(panel(true));
  getByRole("textbox").focus();
  rerender(panel(false));
  expect(getByRole("tab")).toHaveFocus();
  // Nobody has done anything since: the next box of the same question has it again.
  rerender(panel(true));
  expect(getByRole("textbox")).toHaveFocus();
});

it.each([
  ["to its selected tab in one column", true, '[role="tab"]'],
  ["to the message box beside it", false, "textarea"],
])("leads past an open panel %s", (_, narrow, to) => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: narrow && query.includes("width") }));
  document.body.innerHTML =
    '<main data-tile="a"><button>Deny</button><textarea></textarea><aside class="panel"><button role="tab" aria-selected="true">Why</button></aside></main>';
  focusTile(document.querySelector("button"));
  expect(document.activeElement).toBe(document.querySelector(to));
});
