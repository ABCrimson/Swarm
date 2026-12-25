import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

  it.for([
    ["success", "Saved"],
    ["error", "Failed"],
    ["warning", "Careful"],
    ["info", "Heads Up"],
  ] as const)("renders the %s toast with rich colors on", async ([type, title]) => {
    render(<SwarmToaster />);

    act(() => {
      toast[type](title);
    });

    const item = await findToast(title);
    // Sonner only applies `--<type>-bg/-border/-text` under this attribute pair.
    expect(item).toHaveAttribute("data-rich-colors", "true");
    expect(item).toHaveAttribute("data-type", type);
    // An inline background would beat Sonner's rich-color rule and hide the tint.
    expect(item.style.background).toBe("");
    expect(item.style.backgroundColor).toBe("");
  });

  it("sets every typed color variable on the toaster from the theme tokens", async () => {
    render(<SwarmToaster />);

    act(() => {
      toast.success("Saved");
    });

    const toaster = (await findToast("Saved")).closest<HTMLElement>("[data-sonner-toaster]");
    expect(toaster).not.toBeNull();
    // Each variable is an important arbitrary-property utility (important, because Sonner's own
    // unlayered defaults would otherwise outrank the `utilities` layer) built from a theme token.
    const classes = toaster?.className.split(/\s+/) ?? [];
    for (const type of ["success", "error", "warning", "info"]) {
      for (const part of ["bg", "border", "text"]) {
        const utility = classes.find((c) => c.startsWith(`[--${type}-${part}:`));
        expect(utility, `--${type}-${part}`).toMatch(/var\(--color-[a-z-]+\).*\]!$/);
      }
    }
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
