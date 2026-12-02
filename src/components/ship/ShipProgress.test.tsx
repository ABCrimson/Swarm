import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ShipProgress } from "#components/ship/ShipProgress";

describe("ShipProgress", () => {
  it("shows one row per step — its latest status — in first-seen order", () => {
    render(
      <ShipProgress
        rows={[
          { step: "staging", status: "running", detail: null },
          { step: "staging", status: "ok", detail: "0 Skipped" },
          { step: "commit", status: "running", detail: null },
          { step: "commit", status: "error", detail: "hook failed" },
        ]}
      />,
    );

    const list = screen.getByRole("list", { name: "Ship Progress" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Staging — Done");
    expect(rows[0]).toHaveTextContent("0 Skipped");
    expect(rows[1]).toHaveTextContent("Commit — Failed");
    expect(rows[1]).toHaveTextContent("hook failed");
  });

  it("is a polite live region, so each step's outcome is announced", () => {
    render(<ShipProgress rows={[{ step: "push", status: "running", detail: null }]} />);

    const list = screen.getByRole("list", { name: "Ship Progress" });
    expect(list).toHaveAttribute("aria-live", "polite");
    expect(list).toHaveTextContent("Push — In Progress");
  });

  it("labels the compare step as building the link — the page opens only after the ship settles", () => {
    render(
      <ShipProgress
        rows={[{ step: "compare", status: "ok", detail: "https://github.com/o/r/compare/a...b" }]}
      />,
    );
    expect(screen.getByRole("listitem")).toHaveTextContent("Compare Page Link — Done");
  });

  // A failed step's detail is the backend's lead, which can name a
  // worker-chosen branch; an ok step's can be the pushed ref.
  it("shows a step's detail and its tooltip escaped", () => {
    render(
      <ShipProgress
        rows={[
          {
            step: "commit",
            status: "error",
            detail: "hook\u202E\u2066x\u2069\u200B\uFEFF\u001B[0m\nmore",
          },
        ]}
      />,
    );

    const detail = screen.getByText(String.raw`hook\u202E\u2066x\u2069\u200B\uFEFF\u001B[0m\nmore`);
    expect(detail).toHaveAttribute(
      "title",
      String.raw`hook\u202E\u2066x\u2069\u200B\uFEFF\u001B[0m\nmore`,
    );
  });

  // A failed step's detail is a lead: its backticked runs show as code, and
  // the tooltip and the live region read them without the backticks.
  it("draws a failed step's backticked run as code, without its backticks", () => {
    render(
      <ShipProgress
        rows={[
          { step: "push", status: "error", detail: "`origin` Has Commits This Branch Doesn't." },
        ]}
      />,
    );

    const row = screen.getByRole("listitem");
    const code = row.querySelector("code");
    expect(code?.textContent).toBe("origin");
    const detail = code?.parentElement;
    expect(detail?.textContent).toBe("origin Has Commits This Branch Doesn't.");
    expect(detail).toHaveAttribute("title", "origin Has Commits This Branch Doesn't.");
    expect(row.textContent).not.toContain("`");
  });

  // Only a failed step's detail is a lead: a pushed ref is a name, so a
  // backtick in it shows as typed.
  it("shows an ok step's detail as typed, backticks included", () => {
    const ref = "origin/feat`x`";
    render(<ShipProgress rows={[{ step: "push", status: "ok", detail: ref }]} />);

    const detail = screen.getByText(ref);
    expect(detail.querySelector("code")).toBeNull();
    expect(detail).toHaveAttribute("title", ref);
  });

  it("falls back to the raw step name for a step it has no label for", () => {
    render(<ShipProgress rows={[{ step: "verify", status: "ok", detail: null }]} />);
    expect(screen.getByRole("listitem")).toHaveTextContent("verify — Done");
  });
});
