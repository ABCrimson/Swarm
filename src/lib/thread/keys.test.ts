import { describe, expect, it } from "vitest";
import { type KeyPlace, rowKey, shellKey } from "#lib/thread/keys";

const press = (key: string, more: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, ...more });
const digit = (at: number, more: KeyboardEventInit = {}) =>
  press(`${at}`, { code: `Digit${at}`, altKey: true, ...more });
const PLACE: KeyPlace = { desktop: false, mac: false, typing: false };

describe("shellKey", () => {
  it("knows its own keys, also while something is typed", () => {
    for (const typing of [false, true]) {
      const place = { ...PLACE, typing };
      expect(shellKey(press("n", { altKey: true }), place)).toEqual({ do: "new" });
      expect(shellKey(press("j", { ctrlKey: true }), place)).toEqual({ do: "next" });
      expect(shellKey(digit(3), place)).toEqual({ do: "open", place: 2 });
    }
    expect(shellKey(digit(0), PLACE)).toBeNull();
  });

  it("leaves Ctrl+N to a browser, and Ctrl+Z to a text field", () => {
    const n = press("n", { ctrlKey: true });
    expect(shellKey(n, PLACE)).toBeNull();
    expect(shellKey(n, { ...PLACE, desktop: true })).toEqual({ do: "new" });
    const z = press("z", { ctrlKey: true });
    expect(shellKey(z, PLACE)).toEqual({ do: "undo" });
    expect(shellKey(z, { ...PLACE, typing: true })).toBeNull();
    expect(shellKey(press("z", { ctrlKey: true, shiftKey: true }), PLACE)).toBeNull();
  });

  it("leaves Option to the text of a Mac, where it types a character", () => {
    const typing = { ...PLACE, mac: true, typing: true };
    expect(shellKey(press("˜", { code: "KeyN", altKey: true }), typing)).toBeNull();
    expect(shellKey(digit(1), typing)).toBeNull();
    expect(shellKey(digit(1), { ...typing, typing: false })).toEqual({ do: "open", place: 0 });
    expect(shellKey(press("j", { metaKey: true }), typing)).toEqual({ do: "next" });
  });

  it("hears nothing while a character is composed, and a held key once", () => {
    expect(shellKey(press("n", { altKey: true, isComposing: true }), PLACE)).toBeNull();
    expect(shellKey(press("j", { ctrlKey: true, repeat: true }), PLACE)).toBeNull();
  });

  it("shows the panel and goes round the parts of the frame, also while something is typed", () => {
    for (const typing of [false, true]) {
      const place = { ...PLACE, typing };
      expect(shellKey(press(".", { code: "Period", ctrlKey: true }), place)).toEqual({
        do: "panel",
      });
      expect(shellKey(press("F6", { code: "F6" }), place)).toEqual({ do: "part", by: 1 });
      expect(shellKey(press("F6", { code: "F6", shiftKey: true }), place)).toEqual({
        do: "part",
        by: -1,
      });
    }
  });

  it("closes the panel with Escape, but not for one who types", () => {
    const leave = press("Escape", { code: "Escape" });
    expect(shellKey(leave, PLACE)).toEqual({ do: "close" });
    expect(shellKey(leave, { ...PLACE, typing: true })).toBeNull();
  });

  it("opens Settings with Ctrl+, also while something is typed, but for a browser on a Mac, whose key it is", () => {
    const comma = press(",", { code: "Comma", ctrlKey: true });
    for (const typing of [false, true]) {
      expect(shellKey(comma, { ...PLACE, typing })).toEqual({ do: "settings" });
    }
    const command = press(",", { code: "Comma", metaKey: true });
    expect(shellKey(command, { ...PLACE, mac: true })).toBeNull();
    expect(shellKey(comma, { ...PLACE, mac: true })).toBeNull();
    expect(shellKey(command, { ...PLACE, mac: true, desktop: true })).toEqual({ do: "settings" });
  });

  it("is not AltGr, which types", () => {
    expect(shellKey(digit(2, { ctrlKey: true }), PLACE)).toBeNull();
  });
});

describe("rowKey", () => {
  it("takes one letter alone, whatever Caps Lock does", () => {
    expect(["a", "D", "s", "p", "z", "F2", "w"].map((key) => rowKey(press(key)))).toEqual([
      "allow",
      "deny",
      "settle",
      "pin",
      "snooze",
      "rename",
      "why",
    ]);
    expect(rowKey(press("Enter"))).toBeNull();
    expect(rowKey(press("constructor"))).toBeNull();
  });

  it("takes no letter with a modifier, and a held one once", () => {
    for (const more of ["altKey", "ctrlKey", "metaKey", "shiftKey", "isComposing", "repeat"]) {
      expect(rowKey(press("a", { [more]: true }))).toBeNull();
    }
  });
});
