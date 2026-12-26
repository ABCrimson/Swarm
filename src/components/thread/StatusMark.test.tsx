import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatusMark } from "#components/thread/StatusMark";
import { URGENCY } from "#lib/thread/status";

describe("StatusMark", () => {
  it("names each state, and gives no two the same shape", () => {
    render(URGENCY.map((kind) => <StatusMark key={kind} kind={kind} />));
    const marks = screen.getAllByRole("img");
    expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "Needs You",
      "Failed",
      "Limited",
      "Working",
      "Waiting",
      "Queued",
      "Finished",
      "Silent",
      "Stopped",
      "New",
      "Idle",
      "Ended",
    ]);
    // Without the classes that only colour: what is left has to tell them apart. The last three rest.
    const shapes = marks.map((mark) => mark.innerHTML.replaceAll(/ ?mark-(?:wait|fail|live)/g, ""));
    expect(new Set(shapes.slice(0, 9)).size).toBe(9);
    expect(shapes.slice(9)).toEqual(["", "", ""]);
  });

  it("says its word under the pointer where no word stands beside it", () => {
    const { container, rerender } = render(<StatusMark kind="silent" />);
    expect(container.querySelector("title")).toBeNull();
    rerender(<StatusMark kind="silent" tip />);
    expect(container.querySelector("title")).toHaveTextContent("Silent");
  });
});
