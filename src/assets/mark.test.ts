import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

/** A file of the repository, from the root vitest runs in. */
const read = (path: string) => readFileSync(path);
const text = (path: string) => readFileSync(path, "utf8");

/** Width, colour type and, for the flat RGBA that `pnpm mark` writes, the channels of a pixel. */
function png(file: Buffer) {
  expect(file.subarray(0, 8)).toStrictEqual(Buffer.from("89504e470d0a1a0a", "hex"));
  const width = file.readUInt32BE(16);
  // One IDAT, right after IHDR; no row has a filter.
  const rows = inflateSync(file.subarray(41, 41 + file.readUInt32BE(33)));
  return {
    size: [width, file.readUInt32BE(20)],
    colourType: file[25],
    at: (x: number, y: number) => [
      ...rows.subarray(y * (width * 4 + 1) + 1 + x * 4).subarray(0, 4),
    ],
  };
}

function ico(file: Buffer) {
  return Array.from({ length: file.readUInt16LE(4) }, (_, i) => {
    const entry = 6 + 16 * i;
    const at = file.readUInt32LE(entry + 12);
    return {
      named: file[entry] || 256,
      ...png(file.subarray(at, at + file.readUInt32LE(entry + 8))),
    };
  });
}

function icns(file: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  for (let at = 8; at < file.length; at += file.readUInt32BE(at + 4)) {
    entries.set(
      file.toString("latin1", at, at + 4),
      file.subarray(at + 8, at + file.readUInt32BE(at + 4)),
    );
  }
  return entries;
}

/** The path of one cut in the source, and its strokes. */
function cut(id: string) {
  const path = new RegExp(`id="cut-${id}" d="([^"]+)"`).exec(text("src/assets/mark.svg"))?.[1];
  if (path === undefined) throw new Error(`No cut ${id}`);
  const strokes = [...path.matchAll(/M(\d+) (\d+)h(\d+)v(\d+)/g)].map((m) =>
    m.slice(1).map(Number),
  );
  return { path, strokes };
}

const isInk = ([r = 255]: number[]) => r < 60;

describe("the app icons", () => {
  it("has every file the bundler is told of", () => {
    const { bundle } = JSON.parse(text("src-tauri/tauri.conf.json")) as {
      bundle: { icon: string[]; windows: { nsis: Record<string, string> } };
    };
    for (const path of [...bundle.icon, ...Object.values(bundle.windows.nsis)]) {
      expect(read(`src-tauri/${path}`).length, path).toBeGreaterThan(100);
    }
  });

  it.each([
    ["src-tauri/icons/icon.png", 1024],
    ["src-tauri/icons/128x128@2x.png", 256],
    ["src-tauri/icons/128x128.png", 128],
    ["src-tauri/icons/32x32.png", 32],
    ["src-tauri/icons/macos-layer.png", 1024],
    ["src/assets/icon-32.png", 32],
    ["src/assets/apple-touch-icon.png", 180],
    ["site/apple-touch-icon.png", 180],
  ])("%s is %i px of RGBA, which tauri-codegen requires", (path, size) => {
    expect(png(read(path))).toMatchObject({ size: [size, size], colourType: 6 });
  });

  it.each([
    ["src-tauri/icons/icon.ico", [16, 20, 24, 32, 40, 48, 64, 128, 256]],
    ["site/favicon.ico", [16, 32, 48]],
  ])("%s holds each size as itself", (path, sizes) => {
    const entries = ico(read(path));
    expect(entries.map(({ named }) => named)).toStrictEqual(sizes);
    expect(entries.map(({ size }) => size)).toStrictEqual(sizes.map((size) => [size, size]));
  });

  it("draws the cut made for each small size, not one scaled down", () => {
    const icons = new Map(ico(read("src-tauri/icons/icon.ico")).map((icon) => [icon.named, icon]));
    for (const [size, id, scale] of [
      [16, "16", 1],
      [20, "20", 1],
      [24, "24", 1],
      [32, "32", 1],
      [40, "20", 2],
      [48, "24", 2],
    ] as const) {
      const { strokes } = cut(id);
      for (const [x = 0, y = 0, w = 0, h = 0] of strokes) {
        const middle = (x + w / 2) * scale;
        const seen = [y * scale - 1, y * scale, (y + h) * scale - 1, (y + h) * scale].map((row) =>
          isInk(icons.get(size)?.at(middle, row) ?? []),
        );
        expect(seen, `${size} px, stroke at ${y}`).toStrictEqual([false, true, true, false]);
      }
    }
  });

  it("holds every macOS size, with the two an app bundle shows scrambled as PNG packed", () => {
    const file = read("src-tauri/icons/icon.icns");
    expect(file.readUInt32BE(4)).toBe(file.length);
    const entries = icns(file);
    const sizes = Object.entries({
      ic11: 32,
      ic12: 64,
      ic07: 128,
      ic13: 256,
      ic08: 256,
      ic14: 512,
      ic09: 512,
      ic10: 1024,
    });
    expect([...entries.keys()].toSorted()).toStrictEqual(
      ["is32", "s8mk", "il32", "l8mk", ...sizes.map(([type]) => type)].toSorted(),
    );
    for (const [type, size] of sizes) {
      expect(png(entries.get(type) ?? Buffer.alloc(0)).size, type).toStrictEqual([size, size]);
    }
    for (const [type, mask, twin] of [["il32", "l8mk", "ic11"]] as const) {
      const packed = entries.get(type) ?? Buffer.alloc(0);
      const plain: number[] = [];
      for (let i = 0; i < packed.length; ) {
        const n = packed[i++] ?? 0;
        if (n >= 0x80) plain.push(...new Array<number>(n - 125).fill(packed[i++] ?? 0));
        else for (const end = i + n + 1; i < end; i++) plain.push(packed[i] ?? 0);
      }
      expect(plain).toHaveLength(32 * 32 * 3);
      const picture = png(entries.get(twin) ?? Buffer.alloc(0));
      for (let i = 0; i < 32 * 32; i++) {
        const pixel = [0, 1, 2].map((k) => plain[k * 1024 + i]);
        expect([...pixel, entries.get(mask)?.[i]]).toStrictEqual(picture.at(i % 32, i >> 5));
      }
    }
  });
});

describe("the bare mark", () => {
  it.each([
    ["site/favicon.svg", "16"],
    ["src/assets/favicon.svg", "16"],
    ["site/mark-24.svg", "24"],
  ])("%s is one cut with an ink for the day and one for the night", (path, id) => {
    const svg = text(path);
    expect(svg).toContain(`<path d="${cut(id).path}"/>`);
    const inks =
      /path\{fill:oklch\(([\d.]+) .*prefers-color-scheme:dark\)\{path\{fill:oklch\(([\d.]+) /
        .exec(svg)
        ?.slice(1)
        .map(Number);
    const [day = 1, night = 0] = inks ?? [];
    expect(day).toBeLessThan(0.4);
    expect(night).toBeGreaterThan(0.8);
  });

  it("is the sign at the top of the thread list", () => {
    expect(text("src/components/shell/Rail.tsx")).toContain(`d="${cut("16").path}"`);
  });
});
