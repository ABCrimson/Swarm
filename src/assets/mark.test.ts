import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

/** A file of the repository, from the root vitest runs in. */
const read = (path: string) => readFileSync(path);
const text = (path: string) => readFileSync(path, "utf8");

/** Size, colour type and the channels of a pixel of an RGBA picture that `pnpm mark` wrote. */
function png(file: Buffer) {
  expect(file.subarray(0, 8)).toStrictEqual(Buffer.from("89504e470d0a1a0a", "hex"));
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const stride = width * 4;
  // One IDAT, right after IHDR.
  const raw = inflateSync(file.subarray(41, 41 + file.readUInt32BE(33)));
  // A row of nothing above and a pixel of nothing on the left, which the first ones are guessed from.
  const line = stride + 4;
  const rows = Buffer.alloc(line * (height + 1));
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const here = (y + 1) * line + 4 + i;
      const [left = 0, up = 0, corner = 0] = [here - 4, here - line, here - line - 4].map(
        (at) => rows[at],
      );
      const near = [left, up, corner].toSorted(
        (one, two) => Math.abs(left + up - corner - one) - Math.abs(left + up - corner - two),
      );
      const guess = [0, left, up, (left + up) >> 1, near[0] ?? 0][filter ?? 0] ?? 0;
      rows[here] = (raw[y * (stride + 1) + 1 + i] ?? 0) + guess;
    }
  }
  return {
    size: [width, height],
    colourType: file[25],
    at: (x: number, y: number) => [...rows.subarray((y + 1) * line + 4 + x * 4).subarray(0, 4)],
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

const source = text("src/assets/mark.svg");

/** One cut of the bare mark in the source. */
function cut(grid: number): string {
  const path = new RegExp(`<path id="cut-${grid}" d="([^"]+)"`).exec(source)?.[1];
  if (path === undefined) throw new Error(`No cut ${grid}`);
  return path;
}

/** Where a row passes from the ground onto a thread or off it. */
function sides(row: readonly number[][]): number[] {
  const thread = row.map(([, green = 0]) => green > 90);
  return thread.flatMap((on, x) => (on === (thread[x - 1] ?? false) ? [] : [x]));
}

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

  /** The pictures of the .ico, each with the pixels it leaves clear round its plate. */
  const windows = (from: number, to: number) =>
    ico(read("src-tauri/icons/icon.ico")).flatMap((icon) => {
      if (icon.named < from || icon.named > to) return [];
      const [, clear = 0] =
        [
          [256, 10],
          [128, 5],
          [40, 2],
          [36, 1],
        ].find(([n = 0]) => icon.named >= n) ?? [];
      return [{ ...icon, clear }];
    });
  const row = ({ size: [width = 0], at }: ReturnType<typeof png>, y: number) =>
    Array.from({ length: width }, (_, x) => at(x, y));

  it("lets the three threads in on whole pixels at every small size", () => {
    for (const icon of windows(16, 72)) {
      // Clear of the rim and its corners, and before the threads turn.
      const y = icon.named < 28 ? 1 : icon.clear + 3;
      const seen = sides(row(icon, y));
      expect(seen, `${icon.named} px`).toHaveLength(6);
      const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = seen;
      expect([d - c, f - e], `${icon.named} px, one thickness`).toStrictEqual([b - a, b - a]);
      expect(e - c, `${icon.named} px, one distance`).toBe(c - a);
      expect(c - b, `${icon.named} px, air between them`).toBeGreaterThanOrEqual((b - a) / 2);
      // No blended column between ground and thread.
      for (const x of seen) {
        const [one, two] = [icon.at(x - 1, y)[1] ?? 0, icon.at(x, y)[1] ?? 0];
        expect(Math.min(one, two), `${icon.named} px at ${x}`).toBeLessThan(45);
        expect(Math.max(one, two), `${icon.named} px at ${x}`).toBeGreaterThan(110);
      }
    }
  });

  it("lets the outer threads out through the flat of the roundest plates' top edge", () => {
    const mac = icns(read("src-tauri/icons/icon.icns"));
    for (const [name, file, clear] of [
      ["macOS", mac.get("ic10"), 100],
      ["Linux", read("src-tauri/icons/icon.png"), 96],
    ] as const) {
      const icon = png(file ?? Buffer.alloc(0));
      const side = 1024 - 2 * clear;
      // Under the corner's curve and before the threads turn.
      const seen = sides(row(icon, clear + 60)).filter((x) => x > clear + 80 && x < 944 - clear);
      expect(seen, name).toHaveLength(6);
      // From 0.16 of the plate on, its edge falls by less than 2 in 100.
      expect((seen[0] ?? 0) - clear, name).toBeGreaterThan(side * 0.16);
      expect(1024 - clear - (seen[5] ?? 0), name).toBeGreaterThan(side * 0.16);
    }
  });

  it("keeps the plate whole where the cord leaves it: one rim along all four edges, from 28 px", () => {
    for (const { named, clear, at } of windows(28, 256)) {
      const [first, last] = [clear, named - 1 - clear];
      const rim = at(first, named / 2);
      // The corners are round: they take less than 3 in 10 of an edge.
      for (let i = Math.ceil(named * 0.3); i <= named * 0.7; i++) {
        for (const pixel of [at(i, first), at(i, last), at(first, i), at(last, i)]) {
          expect(pixel, `${named} px, ${i} along an edge`).toStrictEqual(rim);
        }
      }
    }
  });

  it("gives one thread the app's live colour, and the bare mark none", () => {
    const live = /--color-live: (oklch\([^)]+\));/.exec(text("src/styles/tokens.css"))?.[1];
    for (const side of [14, 16, 20, 24]) {
      const flat = new RegExp(`<symbol id="cord-${side}"[^>]*>(.+)</symbol>`).exec(source)?.[1];
      expect(flat?.split(`fill="${live}"`), `${side} px`).toHaveLength(2);
    }
    expect(source.match(/<path id="cut-[^>]*fill/)).toBeNull();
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
    ["site/favicon.svg", 16, [16, 20, 24, 28, 32]],
    ["src/assets/favicon.svg", 16, [16, 20, 24, 28, 32]],
    ["site/mark.svg", 24, [24, 30, 36, 42, 48]],
  ])(
    "%s has the cuts for 100 to 200%%, and an ink for the day and one for the night",
    (file, box, grids) => {
      expect(paths(file)).toStrictEqual(grids.map((grid) => [+(box / grid).toFixed(6), cut(grid)]));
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

  it("has the same strands at every size: at 16 px one less, for want of room", () => {
    for (const [, grid, path] of source.matchAll(/<path id="cut-(\d+)" d="([^"]+)"/g)) {
      const pieces = path?.split("M").slice(1) ?? [];
      expect(pieces, `cut ${grid}`).toHaveLength(grid === "16" ? 4 : 5);
    }
  });

  it("is asked for by the scale of the display in every page of the site", () => {
    for (const page of ["site/_template.html", "site/index.html"]) {
      for (const [, id, scale] of text(page).matchAll(/mark\.svg#(x[\d.]+) ([\d.]+)x/g)) {
        expect(id, page).toBe(`x${scale}`);
        expect(text("site/mark.svg"), page).toContain(`id="${id}"`);
      }
      expect(text(page).match(/mark\.svg#x/g), page).toHaveLength(4);
    }
  });

  it("is the sign at the top of the thread list, in each cut its stylesheet can show", () => {
    const rail = text("src/components/shell/Rail.tsx");
    const css = text("src/styles/shell.css");
    for (const grid of [16, 20, 24, 28, 32]) {
      const path = new RegExp(`<path[^>]*className="cut-${grid}"[^>]*>`).exec(rail)?.[0];
      expect(path).toContain(`d="${cut(grid)}"`);
      if (grid > 16) expect(path).toContain(`scale(${+(16 / grid).toFixed(6)})`);
      expect(css).toContain(`.brand .cut-${grid} {`);
    }
  });
});
