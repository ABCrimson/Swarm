import { act, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentPageAtom, oneColumnAtom } from "#store/ui";

// The global setup stubs sonner out; this suite exercises the real toaster.
vi.unmock("sonner");

const { SwarmToaster } = await import("#components/ui/Toast");
const { toast } = await import("sonner");

/** The `<li data-sonner-toast>` that renders the toast titled `title`. */
async function findToast(title: string): Promise<HTMLElement> {
  const text = await screen.findByText(title);
  const item = text.closest<HTMLElement>("[data-sonner-toast]");
  if (!item) throw new Error(`no toast element around "${title}"`);
  return item;
}

describe("SwarmToaster", () => {
  afterEach(() => {
    act(() => {
      toast.dismiss();
    });
  });

  it.each([
    ["success", "tick"],
    ["warning", "ring"],
    ["error", "diamond"],
    ["info", "line"],
  ] as const)("begins a toast of %s with a %s that nobody has to hear", async (kind, shape) => {
    render(<SwarmToaster />);
    act(() => void toast[kind]("Said"));
    const mark = (await findToast("Said")).querySelector("svg[data-shape]");
    expect(mark).toHaveAttribute("data-shape", shape);
    expect(mark).toHaveAttribute("aria-hidden", "true");
  });

  it.each([
    [
      "beside the threads at the foot of the rail",
      false,
      "bottom",
      "left",
      "--offset-bottom",
      "96px",
    ],
    ["in one column under the head of a thread", true, "top", "center", "--offset-top", "104px"],
  ] as const)("opens toasts %s", async (_, one, y, x, name, by) => {
    const store = createStore();
    store.set(currentPageAtom, "threads");
    render(
      <Provider store={store}>
        <SwarmToaster />
      </Provider>,
    );
    act(() => {
      store.set(oneColumnAtom, one);
      toast.error("Failed");
    });
    const toaster = (await findToast("Failed")).closest<HTMLElement>("[data-sonner-toaster]");
    expect(toaster).toHaveAttribute("data-y-position", y);
    expect(toaster).toHaveAttribute("data-x-position", x);
    expect(toaster?.style.getPropertyValue(name)).toBe(by);
  });

  it("opens toasts at the top centre, 8 px below the top bar", async () => {
    render(<SwarmToaster />);

    act(() => {
      toast.error("Failed");
    });

    const toaster = (await findToast("Failed")).closest<HTMLElement>("[data-sonner-toaster]");
    expect(toaster).toHaveAttribute("data-y-position", "top");
    expect(toaster).toHaveAttribute("data-x-position", "center");
    expect(toaster?.style.getPropertyValue("--offset-top")).toBe("56px");
    expect(toaster?.style.getPropertyValue("--mobile-offset-top")).toBe("56px");
  });
});
