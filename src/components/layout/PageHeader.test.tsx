import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity } from "react";
import { describe, expect, it, vi } from "vitest";
import { PageHeader } from "#components/layout/PageHeader";
import { HeadContext, type ViewDoors, ViewDoorsContext } from "#hooks/useViewDoors";

describe("PageHeader", () => {
  it("renders the page's one h1 with its subtitle and actions", () => {
    render(
      <PageHeader
        title="Sessions"
        subtitle="Saved Conversations"
        actions={<button type="button">New Session</button>}
      />,
    );

    const header = screen.getByRole("banner");
    expect(screen.getByRole("heading", { level: 1, name: "Sessions" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(header).toHaveTextContent("Saved Conversations");
    expect(screen.getByRole("button", { name: "New Session" }).closest("header")).toBe(header);
  });

  it("omits the subtitle line when none is given", () => {
    render(<PageHeader title="Logs" />);

    const header = screen.getByRole("banner");
    expect(header.querySelector("p")).toBeNull();
    expect(header).toHaveTextContent(/^Logs$/);
  });

  it("has no way back in the classic view, and takes no focus there", () => {
    render(<PageHeader title="Logs" />);
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(document.body).toHaveFocus();
  });
});

describe("PageHeader beside the threads", () => {
  const doors = {
    back: vi.fn(),
    openThread: vi.fn(),
    openStep: vi.fn(),
    newThread: vi.fn(),
  } satisfies ViewDoors;
  const page = (mode: "visible" | "hidden") => (
    <ViewDoorsContext value={doors}>
      <button type="button">Row</button>
      <Activity mode={mode}>
        <main data-view="tools">
          <PageHeader title="Tools" />
          <input aria-label="Name" />
          <button type="button">Delete</button>
        </main>
      </Activity>
    </ViewDoorsContext>
  );
  /** The page goes behind a thread and comes back. */
  const away = async (rerender: (ui: React.ReactNode) => void) => {
    screen.getByRole("button", { name: "Row" }).focus();
    await act(async () => rerender(page("hidden")));
    await act(async () => rerender(page("visible")));
  };

  it("leads back", async () => {
    render(page("visible"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Back" }));
    expect(doors.back).toHaveBeenCalledOnce();
  });

  it("says on the way back how many threads need you", () => {
    const beside = (waiting: number) => (
      <HeadContext value={{ waiting, ledRef: { current: null } }}>{page("visible")}</HeadContext>
    );
    const { rerender } = render(beside(1));
    expect(screen.getByRole("button", { name: "Back, 1 Needs You" })).toHaveTextContent("1");
    rerender(beside(2));
    expect(screen.getByRole("button", { name: "Back, 2 Need You" })).toHaveTextContent("2");
    rerender(beside(0));
    expect(screen.getByRole("button", { name: "Back" })).toHaveTextContent("");
  });

  it("has the focus on its title each time the page is shown", async () => {
    const { rerender } = render(page("visible"));
    const title = screen.getByRole("heading", { level: 1 });
    expect(title).toHaveFocus();
    await away(rerender);
    expect(title).toHaveFocus();
  });

  it("gives the focus back to the field that was typed in, and to no button", async () => {
    const { rerender } = render(page("visible"));
    const field = screen.getByRole("textbox", { name: "Name" });
    field.focus();
    await away(rerender);
    expect(field).toHaveFocus();
    screen.getByRole("button", { name: "Delete" }).focus();
    await away(rerender);
    expect(screen.getByRole("heading", { level: 1 })).toHaveFocus();
  });

  it("leaves the focus where it went meanwhile when it takes the place of another head", async () => {
    // The log of the recorder arrives while its page is on screen: another head, the same page.
    const shownRef = { current: false };
    const beside = (key: string) => (
      <ViewDoorsContext value={doors}>
        <button type="button">Row</button>
        <main data-view="recorder">
          <PageHeader key={key} title="Recorder" shownRef={shownRef} />
        </main>
      </ViewDoorsContext>
    );
    const { rerender } = render(beside("blank"));
    const title = () => screen.getByRole("heading", { level: 1 });
    expect(title()).toHaveFocus();
    shownRef.current = true;
    // It goes with the head that had it, or it would be nowhere.
    rerender(beside("read"));
    expect(title()).toHaveFocus();
    const row = screen.getByRole("button", { name: "Row" });
    row.focus();
    rerender(beside("read again"));
    expect(row).toHaveFocus();
  });
});
