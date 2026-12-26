import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TurnMargin } from "#components/thread/TurnMargin";

describe("TurnMargin", () => {
  it("names the day, beside the turn or under its request as it is told", () => {
    const { rerender } = render(<TurnMargin day="Dec 23" beside />);
    const margin = screen.getByRole("complementary", { name: "About This Turn" });
    expect(margin).toHaveTextContent(/^Dec 23$/);
    expect(margin).toHaveAttribute("data-beside", "true");
    rerender(<TurnMargin day="Dec 23" beside={false} />);
    expect(margin).toHaveAttribute("data-beside", "false");
  });

  it("is not there at all when it has nothing to say", () => {
    const { container } = render(<TurnMargin day={null} beside />);
    expect(container).toBeEmptyDOMElement();
  });
});
