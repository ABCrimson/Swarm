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
  const path = new RegExp(`id="${id === "master" ? id : `cut-${id}`}" d="([^"]+)"`).exec(
    text("src/assets/mark.svg"),
  )?.[1];
  if (path === undefined) throw new Error(`No cut ${id}`);
  const strokes = [...path.matchAll(/M(\d+) (\d+)h(\d+)v(\d+)/g)].map((m) =>
    m.slice(1).map(Number),
  );
  return { path, strokes };
}

/** The sizes of the .ico that are not the master's, with the scale and the name of their cut. */
const SMALL = [
  ...[16, 20, 24, 28, 30, 32, 36, 40, 42, 60, 72].map((n) => [n, 1, String(n)] as const),
  [48, 2, "24"] as const,
];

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
    ["src/assets/icon-32.png", 32],
    ["src/assets/apple-touch-icon.png", 180],
    ["site/apple-touch-icon.png", 180],
  ])("%s is %i px of RGBA, which tauri-codegen requires", (path, size) => {
    expect(png(read(path))).toMatchObject({ size: [size, size], colourType: 6 });
  });

  it.each([
    ["src-tauri/icons/icon.ico", [16, 20, 24, 28, 30, 32, 36, 40, 42, 48, 60, 64, 72, 128, 256]],
    ["site/favicon.ico", [16, 32, 48]],
  ])("%s holds each size as itself", (path, sizes) => {
    const entries = ico(read(path));
    expect(entries.map(({ named }) => named)).toStrictEqual(sizes);
    expect(entries.map(({ size }) => size)).toStrictEqual(sizes.map((size) => [size, size]));
  });

  /** The pictures of the .ico with the strokes each should show. */
  const ladder = () =>
    ico(read("src-tauri/icons/icon.ico")).map((icon) => {
      const [, scale, id] = SMALL.find(([size]) => size === icon.named) ?? [0, icon.named / 32];
      const strokes = cut(id ?? "master").strokes.map((stroke) => stroke.map((n) => n * scale));
      return { ...icon, strokes, weight: strokes[0]?.[3] ?? 0 };
    });

  it("draws the cut made for each small size, not one scaled down", () => {
    for (const { named, strokes, at } of ladder()) {
      for (const [x = 0, y = 0, w = 0, h = 0] of strokes) {
        const rows = [y - 1, y, y + h - 1, y + h].map((row) => isInk(at(x + w / 2, row)));
        const columns = [x - 1, x, x + w - 1, x + w].map((column) => isInk(at(column, y)));
        expect([rows, columns], `${named} px, stroke at ${y}`).toStrictEqual([
          [false, true, true, false],
          [false, true, true, false],
        ]);
      }
    }
  });

  it("keeps the plate whole round the strokes: paper or rim, never ink, along all four edges", () => {
    for (const { named, at } of ladder()) {
      const clear = named < 64 ? 0 : Math.floor(named / 32);
      const [first, last] = [clear, named - 1 - clear];
      // The corners are round: 2 in 48 of the plate.
      for (let i = first + Math.ceil(named / 24); i <= last - Math.ceil(named / 24); i++) {
        for (const pixel of [at(i, first), at(i, last), at(first, i), at(last, i)]) {
          expect(pixel[0], `${named} px, ${i} along an edge`).toBeGreaterThan(150);
          expect(pixel[3]).toBe(255);
        }
      }
    }
  });

  it("grows heavier by whole pixels, each step lighter for its size than the one before", () => {
    const steps = Map.groupBy(ladder(), ({ weight }) => weight);
    expect([...steps].map(([weight, icons]) => [weight, icons.map(({ named }) => named)])).toEqual([
      [2, [16, 20, 24]],
      [3, [28, 30, 32, 36, 40, 42]],
      [4, [48, 60, 64, 72]],
      [8, [128]],
      [16, [256]],
    ]);
    const heaviest = [...steps].map(([weight, icons]) => weight / (icons[0]?.named ?? 0));
    expect(heaviest).toStrictEqual(heaviest.toSorted((one, two) => two - one));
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
  const paths = (file: string) =>
    [
      ...text(file).matchAll(/<path[^>]*?(?:transform="scale\(([\d.]+)\)"[^>]*?)?\sd="([^"]+)"/g),
    ].map(([, scale = "1", path]) => [Number(scale), path]);

  it.each([
    ["site/favicon.svg", 16, [16, 20, 24, 28]],
    ["src/assets/favicon.svg", 16, [16, 20, 24, 28]],
    ["site/mark.svg", 24, [24, 30, 36, 42]],
  ])(
    "%s has the cuts for 100 to 175%%, and an ink for the day and one for the night",
    (file, box, grids) => {
      expect(paths(file)).toStrictEqual(
        grids.map((grid) => [+(box / grid).toFixed(6), cut(String(grid)).path]),
      );
      const inks =
        /path\{fill:oklch\(([\d.]+) .*prefers-color-scheme:dark\)\{path\{fill:oklch\(([\d.]+) /
          .exec(text(file))
          ?.slice(1)
          .map(Number);
      const [day = 1, night = 0] = inks ?? [];
      expect(day).toBeLessThan(0.4);
      expect(night).toBeGreaterThan(0.8);
    },
  );

  it("is asked for by the scale of the display in every page of the site", () => {
    for (const page of ["site/_template.html", "site/index.html"]) {
      for (const [, id, scale] of text(page).matchAll(/mark\.svg#(x[\d.]+) ([\d.]+)x/g)) {
        expect(id, page).toBe(`x${scale}`);
        expect(text("site/mark.svg"), page).toContain(`id="${id}"`);
      }
      expect(text(page).match(/mark\.svg#x/g), page).toHaveLength(3);
    }
  });

  it("is the sign at the top of the thread list, in each cut its stylesheet can show", () => {
    const rail = text("src/components/shell/Rail.tsx");
    const css = text("src/styles/shell.css");
    for (const grid of [16, 20, 24, 28]) {
      const path = new RegExp(`<path[^>]*className="cut-${grid}"[^>]*>`).exec(rail)?.[0];
      expect(path).toContain(`d="${cut(String(grid)).path}"`);
      if (grid > 16) expect(path).toContain(`scale(${+(16 / grid).toFixed(6)})`);
      expect(css).toContain(`.brand .cut-${grid} {`);
    }
  });
});
