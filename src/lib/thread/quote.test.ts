import { expect, it } from "vitest";
import { quoted } from "#lib/thread/quote";

it("puts every line behind a mark, an empty one too", () => {
  expect(quoted("\n one\n\n> two \n")).toBe("> one\n>\n> > two");
});
