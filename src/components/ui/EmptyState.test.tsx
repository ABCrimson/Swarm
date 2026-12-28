import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EmptyState } from "#components/ui/EmptyState";

describe("EmptyState", () => {
  // The title is a paragraph, not a heading, so the page's heading levels
  // stay unchanged wherever it renders.
  it("renders the title, body and action without adding a heading", () => {
    render(
      <EmptyState
        title="No Workers Running"
        body="Spawn A Worker To Watch The Swarm Come Alive"
        action={<button type="button">Spawn Worker</button>}
      />,
    );

    expect(screen.getByText("No Workers Running", { exact: true }).tagName).toBe("P");
    expect(screen.getByText("Spawn A Worker To Watch The Swarm Come Alive")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Spawn Worker" })).toBeInTheDocument();
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  });

  it("is words alone, and draws nothing", () => {
    const { container } = render(<EmptyState title="No Sessions" />);
    expect(container.querySelector("svg, [aria-hidden]")).toBeNull();
    expect(container).toHaveTextContent(/^No Sessions$/);
  });
});
