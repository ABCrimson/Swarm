import "#test/top-layer-shim";
import { describe, expect, it } from "vitest";
import { isOutside, showModalOnMount } from "#components/ui/dialog";

function dialogWithBox(box: { left: number; right: number; top: number; bottom: number }) {
  const dialog = document.createElement("dialog");
  dialog.getBoundingClientRect = () =>
    DOMRect.fromRect({
      x: box.left,
      y: box.top,
      width: box.right - box.left,
      height: box.bottom - box.top,
    });
  return dialog;
}

describe("isOutside", () => {
  const dialog = dialogWithBox({ left: 10, right: 110, top: 20, bottom: 120 });

  it("is false inside and on the border box edge", () => {
    expect(isOutside(dialog, 50, 50)).toBe(false);
    expect(isOutside(dialog, 10, 20)).toBe(false);
    expect(isOutside(dialog, 110, 120)).toBe(false);
  });

  it("is true past any edge", () => {
    expect(isOutside(dialog, 9, 50)).toBe(true);
    expect(isOutside(dialog, 111, 50)).toBe(true);
    expect(isOutside(dialog, 50, 19)).toBe(true);
    expect(isOutside(dialog, 50, 121)).toBe(true);
  });
});

describe("showModalOnMount", () => {
  it("opens a closed dialog once and ignores null", () => {
    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    showModalOnMount(null);
    showModalOnMount(dialog);
    expect(dialog.open).toBe(true);
    expect(() => showModalOnMount(dialog)).not.toThrow();
    dialog.remove();
  });
});
