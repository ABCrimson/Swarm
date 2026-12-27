/**
 * The mark's files: `pnpm mark` writes them, `pnpm check:mark` says whether
 * they are current.
 *
 * `src/assets/mark.svg` is the one source: the five strokes, drawn again on
 * whole pixels for each small size, and the outlines of the word and of the
 * card's lines. Everything else comes from it: the app icons
 * (`src-tauri/icons`), the favicons, touch icons and card of the app and the
 * docs site, the README's banner, and the sign at the top of the thread list
 * (`Rail.tsx`). The pinned Playwright's Chromium draws the pictures; the .ico
 * and the .icns hold those pictures, never the SVG, whose OKLCH colours few
 * icon tools read.
 *
 * Only corners, curves and the shadow are blended, so `--check` compares
 * pixels and lets a channel differ by TOLERANCE: another system's Chromium may
 * round an edge differently.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { argv, stderr } from "node:process";
import { styleText } from "node:util";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const root = resolve(import.meta.dirname, "..");
const SOURCE = "src/assets/mark.svg";
const RAIL = "src/components/shell/Rail.tsx";
const TOLERANCE = 4;

/** The threads' own ground, ink and faint line (src/styles/tokens.css). */
const DAY = {
  paper: "oklch(0.968 0.002 230)",
  ink: "oklch(0.255 0.008 230)",
  rim: "oklch(0.76 0.006 230)",
};
const NIGHT = {
  paper: "oklch(0.188 0.004 230)",
  ink: "oklch(0.925 0.004 230)",
  rim: "oklch(0.4 0.006 230)",
};

interface Stroke {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Straight (not premultiplied) RGBA. */
interface Picture {
  readonly width: number;
  readonly height: number;
  readonly rgba: Buffer;
}

// ── The source ────────────────────────────────────────

const source = readFileSync(resolve(root, SOURCE), "utf8");

function outline(id: string): string {
  const d = new RegExp(`<path id="${id}" d="([^"]+)"/>`).exec(source)?.[1];
  if (d === undefined) throw new Error(`${SOURCE} has no path "${id}".`);
  return d;
}

function cut(id: string): readonly Stroke[] {
  const strokes = [...outline(id).matchAll(/M(\d+) (\d+)h(\d+)v(\d+)h-\d+z/g)].map((m) => ({
    x: Number(m[1]),
    y: Number(m[2]),
    w: Number(m[3]),
    h: Number(m[4]),
  }));
  if (strokes.length !== 5 || path(strokes) !== outline(id)) {
    throw new Error(`"${id}" in ${SOURCE} is not five strokes.`);
  }
  return strokes;
}

function path(strokes: readonly Stroke[]): string {
  return strokes.map(({ x, y, w, h }) => `M${x} ${y}h${w}v${h}h-${w}z`).join("");
}

/** The strokes `scale` times as large, moved by `dx` and `dy`. */
function place(strokes: readonly Stroke[], scale: number, dx: number, dy = dx): readonly Stroke[] {
  return strokes.map(({ x, y, w, h }) => ({
    x: x * scale + dx,
    y: y * scale + dy,
    w: w * scale,
    h: h * scale,
  }));
}

/** The strokes that reach the right side of the mark run on to `right`. */
function runOn(strokes: readonly Stroke[], right: number): readonly Stroke[] {
  const last = Math.max(...strokes.map(({ x, w }) => x + w));
  return strokes.map((stroke) =>
    stroke.x + stroke.w === last ? { ...stroke, w: right - stroke.x } : stroke,
  );
}

// ── The drawings ──────────────────────────────────────

function svg(width: number, height: number, inner: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">${inner}</svg>\n`;
}

/**
 * Paper, its rim and the strokes inside it. No stroke meets the edge: on a dark
 * ground the paper between strokes that did would be a figure of its own.
 */
function plate(
  size: number,
  shape: string,
  strokes: readonly Stroke[],
  rim: number,
  shadow = "",
): string {
  // Twice as wide as it shows: `shape` cuts off the outer half.
  const edge = rim === 0 ? "" : ` stroke="${DAY.rim}" stroke-width="${rim * 2}"`;
  return svg(
    size,
    size,
    `<defs><clipPath id="plate"><path d="${shape}"/></clipPath>${shadow}</defs>` +
      `<g${shadow && ' filter="url(#shadow)"'}><g clip-path="url(#plate)">` +
      `<path d="${shape}" fill="${DAY.paper}"${edge}/></g>` +
      `<path d="${path(strokes)}" fill="${DAY.ink}"/></g>`,
  );
}

function roundedSquare(at: number, side: number, r: number): string {
  const flat = side - 2 * r;
  const arc = (x: number, y: number) => `a${r} ${r} 0 0 1 ${x} ${y}`;
  return `M${at + r} ${at}h${flat}${arc(r, r)}v${flat}${arc(-r, r)}h${-flat}${arc(-r, -r)}v${-flat}${arc(r, -r)}z`;
}

/** 1/128 of the icon, and at least a pixel. */
function rim(size: number): number {
  return Math.max(1, Math.round(size / 128));
}

/**
 * The strokes of a square icon. 48 is the 24 doubled, because Tauri gives a
 * window the 48 at 150% and Windows halves it for the title bar.
 */
function squareStrokes(size: number): readonly Stroke[] {
  if (size === 48) return place(cut("cut-24"), 2, 0);
  if (size === 64 || size >= 128) return place(cut("master"), size / 32, 0);
  return cut(`cut-${size}`);
}

/**
 * The Windows and Linux icon. The plate is the whole canvas up to 60 px and
 * leaves 1/32 clear on each side at 64 and from 128, 2 px at 72, so every edge
 * is on a whole pixel. At 16 and 20 px a rim would touch the first and the last
 * stroke, so there is none. `corner` is a share of the plate.
 */
function squareIcon(size: number, corner: number): string {
  const clear = size < 64 ? 0 : Math.floor(size / 32);
  const side = size - 2 * clear;
  const shape = roundedSquare(clear, side, side * corner);
  return plate(size, shape, squareStrokes(size), size < 24 ? 0 : rim(size));
}

/** macOS's body by canvas: its clear edge, as Apple's app icon template has it (macOS 11 to 15). */
const MAC_CLEAR = { 16: 1, 32: 2, 64: 6, 128: 12, 256: 25, 512: 50, 1024: 100 } as const;
type MacSize = keyof typeof MAC_CLEAR;

/** The body's corner, whose curvature has no jump: within 0.6 of Apple's outline of 824. */
function macBody(at: number, side: number): string {
  const r = (side * 185.4) / 824;
  const [a, b, c, d, e, f, g] = [
    1.52866483, 1.08849323, 0.83657, 0.63149399, 0.074911, 0.37282392, 0.16905899,
  ].map((k) => k * r) as [number, number, number, number, number, number, number];
  // One corner, from the top edge to the right one, in distances from the corner's own point.
  const corner = [
    [a, 0],
    [b, 0],
    [c, 0],
    [d, e],
    [f, g],
    [g, f],
    [e, d],
    [0, c],
    [0, b],
    [0, a],
  ] as const;
  const end = at + side;
  const turns: readonly ((u: number, v: number) => readonly [number, number])[] = [
    (u, v) => [end - u, at + v],
    (u, v) => [end - v, end - u],
    (u, v) => [at + u, end - v],
    (u, v) => [at + v, at + u],
  ];
  const point = (p: readonly [number, number]) => p.map((n) => +n.toFixed(3)).join(" ");
  const corners = turns.map((turn) => {
    const [first = "", ...rest] = corner.map(([u, v]) => point(turn(u, v)));
    return `${first}C${rest.join(" ")}`;
  });
  return `M${corners.join("L")}z`;
}

/** The macOS icon: the 32 and 64 take the cut for 24, which fills their body, and from 128 the strokes are the master's. */
function macIcon(size: MacSize): string {
  const clear = MAC_CLEAR[size];
  const side = size - 2 * clear;
  let strokes = place(cut("master"), (size * 3) / 128, size / 8);
  if (size === 16) strokes = cut("cut-16-macos");
  else if (size < 128) strokes = place(cut("cut-24"), size / 32, size / 8);
  const k = size / 1024;
  const shadow =
    size < 128
      ? ""
      : `<filter id="shadow" x="-10%" y="-10%" width="120%" height="120%"><feDropShadow dx="0" dy="${10 * k}" stdDeviation="${5 * k}" flood-color="oklch(0 0 0)" flood-opacity="0.3"/></filter>`;
  return plate(size, macBody(clear, side), strokes, rim(size), shadow);
}

/** The touch icon: paper from edge to edge, because the system rounds it itself. */
function fullBleed(size: number, scale: number): string {
  const strokes = place(cut("master"), scale, size / 2 - 16 * scale);
  return svg(
    size,
    size,
    `<path d="M0 0h${size}v${size}h-${size}z" fill="${DAY.paper}"/>` +
      `<path d="${path(strokes)}" fill="${DAY.ink}"/>`,
  );
}

/** An image takes no colour from its page, so it asks for the scheme itself. */
const BOTH_INKS = `path{fill:${DAY.ink}}@media (prefers-color-scheme:dark){path{fill:${NIGHT.ink}}}`;

/** The cut for `grid` in a box of `box`. */
function fitted(box: number, grid: number, id: string): string {
  const scale = box === grid ? "" : ` transform="scale(${+(box / grid).toFixed(6)})"`;
  return `<path id="${id}"${scale} d="${path(cut(`cut-${grid}`))}"/>`;
}

/**
 * The browser tab: the bare mark in the cut for the pixels it gets, 16 at 100%,
 * 20 at 125%, 24 at 150% and 28 at 175%. Chromium tells an image nothing of the
 * display and draws a tab's icon at its size in pixels, so the width decides;
 * WebKit draws it at 16 and tells the resolution.
 */
function favicon(): string {
  const at = (grid: number, from: number, to: number) =>
    `@media (width:${grid}px),(min-resolution:${from}dppx) and (max-resolution:${to}dppx){#c16{display:none}#c${grid}{display:inline}}`;
  return svg(
    16,
    16,
    `<title>Swarm</title><style>${BOTH_INKS}#c20,#c24,#c28{display:none}` +
      `${at(20, 1.2, 1.3)}${at(24, 1.45, 1.55)}${at(28, 1.7, 1.8)}</style>` +
      [16, 20, 24, 28].map((grid) => fitted(16, grid, `c${grid}`)).join(""),
  );
}

/** The site header's mark, 24 px: its page asks for a cut by name (`srcset` in site/_template.html) and gets the one for 100% without. */
function header(): string {
  return svg(
    24,
    24,
    `<title>Swarm</title><style>${BOTH_INKS}path:not(#x1,:target),svg:has(:target) #x1:not(:target){display:none}</style>` +
      [24, 30, 36, 42].map((grid) => fitted(24, grid, `x${grid / 24}`)).join(""),
  );
}

/** The mark at the right of a sheet, its two right-hand strokes running out through the edge. */
function sheetMark(width: number, scale: number, top: number, clear: number): string {
  return path(
    runOn(place(cut("master"), scale, width - clear - 27 * scale, top - 5 * scale), width),
  );
}

/** The word with its capital `height` high and the top of it at `y`. */
function word(x: number, y: number, height: number): string {
  return `<path transform="translate(${x} ${y}) scale(${+(height / 697).toFixed(6)})" d="${outline("word")}"/>`;
}

/** The link preview: the first line of the word stands level with the first stroke, the last line of text on the foot of the last. */
function card(): string {
  const top = 84;
  const foot = top + 22 * 21;
  return svg(
    1200,
    630,
    `<path d="M0 0h1200v630h-1200z" fill="${DAY.paper}"/><g fill="${DAY.ink}">` +
      `<path d="${sheetMark(1200, 21, top, 84)}"/>${word(84, top, 85)}` +
      `<path transform="translate(84 ${foot - 50}) scale(0.034)" d="${outline("line")}"/></g>`,
  );
}

/** The README's banner: the word stands on the foot of the last stroke. */
function banner({ paper, ink, rim }: typeof DAY): string {
  const top = 48;
  const height = 84;
  return svg(
    1200,
    360,
    `<title>Swarm</title><path d="M.5 .5h1199v359h-1199z" fill="${paper}" stroke="${rim}"/>` +
      `<g fill="${ink}"><path d="${sheetMark(1200, 12, top, 48)}"/>${word(48, top + 22 * 12 - height, height)}</g>`,
  );
}

// ── Pictures and their containers ─────────────────────

const browser = await chromium.launch();
const page = await browser.newPage();

async function draw(markup: string, width: number, height = width): Promise<Picture> {
  await page.setViewportSize({ width, height });
  await page.setContent(`<style>body{margin:0}svg{display:block}</style>${markup}`);
  return readPng(await page.screenshot({ omitBackground: true }));
}

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

/** Reads a PNG of 8-bit RGB or RGBA without interlace: Chromium's, and this script's own. */
function readPng(file: Buffer): Picture {
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const colours = file[25] === 2 ? 3 : 4;
  const data: Buffer[] = [];
  for (let at = 8; at < file.length; at += file.readUInt32BE(at) + 12) {
    if (file.toString("latin1", at + 4, at + 8) === "IDAT") {
      data.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
    }
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * colours;
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const here = y * stride + i;
      const left = i < colours ? 0 : (rows[here - colours] ?? 0);
      const up = y === 0 ? 0 : (rows[here - stride] ?? 0);
      const corner = y === 0 || i < colours ? 0 : (rows[here - stride - colours] ?? 0);
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const [a, b, c] = [up - corner, left - corner, left + up - 2 * corner].map(Math.abs) as [
          number,
          number,
          number,
        ];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      rows[here] = (raw[y * (stride + 1) + 1 + i] ?? 0) + guess;
    }
  }
  if (colours === 4) return { width, height, rgba: rows };
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let i = 0; i < width * height; i++) rows.copy(rgba, i * 4, i * 3, i * 3 + 3);
  return { width, height, rgba };
}

/** RGBA always, which tauri-codegen requires of an icon. The pictures are flat, so no row filter makes them smaller. */
function writePng({ width, height, rgba }: Picture): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 6], 8);
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function writeIco(pictures: readonly Picture[]): Buffer {
  const files = pictures.map(writePng);
  const head = Buffer.alloc(6 + 16 * files.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(files.length, 4);
  let at = head.length;
  for (const [i, file] of files.entries()) {
    const entry = 6 + 16 * i;
    // 256 is written as 0.
    head[entry] = head[entry + 1] = (pictures[i]?.width ?? 0) % 256;
    head.writeUInt16LE(1, entry + 4);
    head.writeUInt16LE(32, entry + 6);
    head.writeUInt32LE(file.length, entry + 8);
    head.writeUInt32LE(at, entry + 12);
    at += file.length;
  }
  return Buffer.concat([head, ...files]);
}

/** One channel in the .icns run-length code: 0x80 + n repeats the next byte n + 3 times, below that n + 1 bytes follow as they are. */
function pack(channel: Buffer): Buffer {
  const out: number[] = [];
  let plain: number[] = [];
  const flush = () => {
    if (plain.length > 0) out.push(plain.length - 1, ...plain);
    plain = [];
  };
  for (let i = 0; i < channel.length; ) {
    const value = channel[i] ?? 0;
    let run = 1;
    while (run < 130 && channel[i + run] === value) run++;
    if (run >= 3) {
      flush();
      out.push(0x80 + run - 3, value);
      i += run;
    } else {
      plain.push(value);
      if (plain.length === 128) flush();
      i++;
    }
  }
  flush();
  return Buffer.from(out);
}

function unpack(packed: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < packed.length; ) {
    const n = packed[i++] ?? 0;
    if (n >= 0x80) out.push(...new Array<number>(n - 0x80 + 3).fill(packed[i++] ?? 0));
    else for (const end = i + n + 1; i < end; i++) out.push(packed[i] ?? 0);
  }
  return Buffer.from(out);
}

/** Entries by type. An app bundle shows a PNG of 16 or 32 at 1x scrambled, so those two are packed RGB with a mask of their own. */
const ICNS_PACKED = { is32: ["s8mk", 16], il32: ["l8mk", 32] } as const;
const ICNS_PNG = {
  ic11: 32,
  ic12: 64,
  ic07: 128,
  ic13: 256,
  ic08: 256,
  ic14: 512,
  ic09: 512,
  ic10: 1024,
} as const satisfies Record<string, MacSize>;

function writeIcns(picture: ReadonlyMap<number, Picture>): Buffer {
  const at = (size: number) => {
    const found = picture.get(size);
    if (found === undefined) throw new Error(`No macOS picture of ${size}.`);
    return found;
  };
  const channel = ({ rgba }: Picture, k: number) =>
    Buffer.from(Uint8Array.from({ length: rgba.length / 4 }, (_, i) => rgba[i * 4 + k] ?? 0));
  const entry = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(type, "latin1");
    head.writeUInt32BE(body.length + 8, 4);
    return Buffer.concat([head, body]);
  };
  return entry(
    "icns",
    Buffer.concat([
      ...Object.entries(ICNS_PACKED).flatMap(([type, [mask, size]]) => [
        entry(type, Buffer.concat([0, 1, 2].map((k) => pack(channel(at(size), k))))),
        entry(mask, channel(at(size), 3)),
      ]),
      ...Object.entries(ICNS_PNG).map(([type, size]) => entry(type, writePng(at(size)))),
    ]),
  );
}

/** Every picture in a .png, .ico or .icns, by its place in the file. */
function pictures(file: Buffer): ReadonlyMap<string, Picture> {
  if (file.subarray(0, 8).equals(PNG_SIGNATURE)) return new Map([["", readPng(file)]]);
  const out = new Map<string, Picture>();
  if (file.toString("latin1", 0, 4) === "icns") {
    const entries = new Map<string, Buffer>();
    for (let at = 8; at < file.length; at += file.readUInt32BE(at + 4)) {
      entries.set(
        file.toString("latin1", at, at + 4),
        file.subarray(at + 8, at + file.readUInt32BE(at + 4)),
      );
    }
    for (const [type, body] of entries) {
      if (body.subarray(0, 8).equals(PNG_SIGNATURE)) out.set(type, readPng(body));
    }
    for (const [type, [mask, size]] of Object.entries(ICNS_PACKED)) {
      const [rgb, alpha] = [entries.get(type), entries.get(mask)];
      if (rgb === undefined || alpha === undefined) continue;
      const plain = unpack(rgb);
      const rgba = Buffer.from(
        Uint8Array.from({ length: size * size * 4 }, (_, i) =>
          i % 4 === 3 ? (alpha[i >> 2] ?? 0) : (plain[(i % 4) * size * size + (i >> 2)] ?? 0),
        ),
      );
      out.set(type, { width: size, height: size, rgba });
    }
    return out;
  }
  for (let i = 0; i < file.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const at = file.readUInt32LE(entry + 12);
    out.set(String(i), readPng(file.subarray(at, at + file.readUInt32LE(entry + 8))));
  }
  return out;
}

function looksLike(a: Picture, b: Picture): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  for (let i = 0; i < a.rgba.length; i += 4) {
    const [alphaA, alphaB] = [a.rgba[i + 3] ?? 0, b.rgba[i + 3] ?? 0];
    if (Math.abs(alphaA - alphaB) > TOLERANCE) return false;
    for (let k = i; k < i + 3; k++) {
      // What shows, not what is stored: a clear pixel has no colour.
      const gap = ((a.rgba[k] ?? 0) * alphaA - (b.rgba[k] ?? 0) * alphaB) / 255;
      if (Math.abs(gap) > TOLERANCE) return false;
    }
  }
  return true;
}

function isCurrent(name: string, wanted: string | Buffer): boolean {
  if (!existsSync(resolve(root, name))) return false;
  const found = readFileSync(resolve(root, name));
  if (typeof wanted === "string") return found.equals(Buffer.from(wanted));
  const [mine, theirs] = [pictures(wanted), pictures(found)];
  return (
    mine.size === theirs.size &&
    mine.entries().every(([key, picture]) => {
      const other = theirs.get(key);
      return other !== undefined && looksLike(picture, other);
    })
  );
}

// ── The files ─────────────────────────────────────────

const WINDOWS_CORNER = 2 / 48;
const LINUX_CORNER = 8 / 128;

const windows = new Map<number, Picture>();
// 24, 30, 36, 42 and 48 are the taskbar's sizes at 100 to 200%; 16, 20, 24, 28 and 32 the title bar's.
for (const size of [16, 20, 24, 28, 30, 32, 36, 40, 42, 48, 60, 64, 72, 128, 256]) {
  windows.set(size, await draw(squareIcon(size, WINDOWS_CORNER), size));
}
const mac = new Map<number, Picture>();
for (const size of [16, 32, 64, 128, 256, 512, 1024] as const) {
  mac.set(size, await draw(macIcon(size), size));
}
const linux = async (size: number) => writePng(await draw(squareIcon(size, LINUX_CORNER), size));
const touch = writePng(await draw(fullBleed(180, 5), 180));
const small = [16, 32, 48].flatMap((size) => windows.get(size) ?? []);

/** The sign's paths, one for each cut that src/styles/shell.css can choose. */
let rail = readFileSync(resolve(root, RAIL), "utf8");
for (const grid of [16, 20, 24, 28]) {
  const sign = new RegExp(`(<path[^>]*className="cut-${grid}"[^>]*\\sd=")[^"]+`);
  if (!sign.test(rail)) throw new Error(`${RAIL} has no path of the class "cut-${grid}".`);
  rail = rail.replace(sign, `$1${path(cut(`cut-${grid}`))}`);
}

const files: Readonly<Record<string, string | Buffer>> = {
  "src-tauri/icons/icon.ico": writeIco([...windows.values()]),
  "src-tauri/icons/icon.icns": writeIcns(mac),
  "src-tauri/icons/icon.png": await linux(1024),
  "src-tauri/icons/128x128@2x.png": await linux(256),
  "src-tauri/icons/128x128.png": await linux(128),
  "src-tauri/icons/32x32.png": await linux(32),
  "src/assets/favicon.svg": favicon(),
  "src/assets/icon-32.png": await linux(32),
  "src/assets/apple-touch-icon.png": touch,
  "site/favicon.svg": favicon(),
  "site/favicon.ico": writeIco(small),
  "site/mark.svg": header(),
  "site/apple-touch-icon.png": touch,
  "site/og.png": writePng(await draw(card(), 1200, 630)),
  ".github/readme/hero-light.svg": banner(DAY),
  ".github/readme/hero-dark.svg": banner(NIGHT),
  [RAIL]: rail,
};
await browser.close();

const stale = Object.entries(files).filter(([name, wanted]) => !isCurrent(name, wanted));
if (!argv.includes("--check")) {
  for (const [name, wanted] of stale) {
    writeFileSync(resolve(root, name), wanted);
    console.log(`wrote ${name}`);
  }
  console.log(`${stale.length} of ${Object.keys(files).length} files were not current.`);
} else if (stale.length > 0) {
  console.error(styleText("red", "check:mark FAILED:", { stream: stderr }));
  for (const [name] of stale) console.error(`  - ${name} is not what ${SOURCE} draws`);
  console.error("Run `pnpm mark`.");
  process.exitCode = 1;
} else {
  console.log(styleText("green", `check:mark OK (${Object.keys(files).length} files)`));
}
