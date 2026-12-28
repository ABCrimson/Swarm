/**
 * The mark's files: `pnpm mark` writes them, `pnpm check:mark` says whether
 * they are current.
 *
 * `src/assets/mark.svg` is the one source: the cord in one ink and the cord of
 * the icon, each drawn again for every small size, and the outlines of the word
 * and of the card's lines. This script draws no line of the cord itself: it puts
 * the paths on their plates and sheets, which are the app icons
 * (`src-tauri/icons`), the favicons, touch icons and card of the app and the
 * docs site, the README's banner, and the sign at the top of the thread list
 * (`Rail.tsx`). The pinned Playwright's Chromium draws the pictures; the .ico
 * and the .icns hold those pictures, never the SVG, whose OKLCH colours few
 * icon tools read.
 *
 * `--check` compares pixels and lets a channel differ by TOLERANCE: another
 * system's Chromium may round an edge or a shade differently.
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

/** The threads' own ground by day, and their ink by day and by night (src/styles/tokens.css). */
const PAPER = "oklch(0.968 0.002 230)";
const DAY_INK = "oklch(0.255 0.008 230)";
const NIGHT_INK = "oklch(0.925 0.004 230)";

/** The icon's plate, and the rim that keeps its edge on a dark bar. */
const PLATE = "oklch(0.215 0.008 230)";
const RIM = "oklch(0.42 0.008 230)";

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

/** The icon's cord for a plate of `side` pixels. */
function cord(side: number): string {
  const drawing = new RegExp(
    `<symbol id="cord-${side}" viewBox="0 0 ${side} ${side}">(.+)</symbol>`,
  ).exec(source)?.[1];
  if (drawing === undefined) throw new Error(`${SOURCE} has no cord for ${side} px.`);
  return drawing;
}

/** The cord at its largest, with its 1024 units `scale` times as large and its corner at `x` and `y`. */
function greatCord(scale: number, x: number, y = x): string {
  return `<g transform="translate(${x} ${y}) scale(${+scale.toFixed(6)})">${cord(1024)}</g>`;
}

// ── The drawings ──────────────────────────────────────

function svg(width: number, height: number, inner: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">${inner}</svg>\n`;
}

/** A square whose corner's curvature has no jump: with `r` 185.4 and `side` 824 it is within 0.6 of the body in Apple's template. */
function body(at: number, side: number, r: number): string {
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

/**
 * An app icon: a dark plate with `clear` pixels round it, and the cord, whose
 * ends run out under the rim, so the plate's edge is whole also where a pale
 * thread meets it on a light bar. Under 28 px a rim would take a pixel that the
 * cord needs, and there the last one is only darker.
 */
function icon(size: number, clear: number, corner: number, shadow = 0): string {
  const side = size - 2 * clear;
  const shape = body(clear, side, side * corner);
  const rim = side < 28 ? 0 : Math.max(1, Math.round(size / 128));
  const within = body(clear + rim, side - 2 * rim, side * corner - rim);
  const drawing =
    side > 68
      ? greatCord(side / 1024, clear)
      : `<g transform="translate(${clear} ${clear})">${cord(side)}</g>`;
  // Twice as wide as it shows: the plate cuts off the outer half.
  const edge = rim
    ? `stroke="${RIM}" stroke-width="${2 * rim}"`
    : `stroke="${PLATE}" stroke-opacity="0.26" stroke-width="2"`;
  const clip = (id: string, d: string) => `<clipPath id="${id}"><path d="${d}"/></clipPath>`;
  const [filter, under] = shadow
    ? [
        `<filter id="shadow" x="-10%" y="-10%" width="120%" height="120%"><feDropShadow dx="0" dy="${shadow}" stdDeviation="${shadow / 2}" flood-color="oklch(0 0 0)" flood-opacity="0.3"/></filter>`,
        `<path d="${shape}" fill="${PLATE}" filter="url(#shadow)"/>`,
      ]
    : ["", ""];
  return svg(
    size,
    size,
    `<defs>${clip("plate", shape)}${clip("within", within)}${filter}</defs>${under}` +
      `<g clip-path="url(#plate)"><path d="${shape}" fill="${PLATE}"/>` +
      `<g clip-path="url(#within)">${drawing}</g><path d="${shape}" fill="none" ${edge}/></g>`,
  );
}

/**
 * The Windows icon by canvas: the pixels left clear on each side. 24, 30, 36, 42
 * and 48 are the taskbar's sizes at 100 to 200%; 16, 20, 24, 28 and 32 the title
 * bar's.
 */
const WINDOWS_CLEAR = {
  16: 0,
  20: 0,
  24: 0,
  28: 0,
  30: 0,
  32: 0,
  36: 1,
  40: 2,
  42: 2,
  48: 2,
  60: 2,
  64: 2,
  72: 2,
  128: 5,
  256: 10,
} as const;
const WINDOWS_CORNER = 168 / 944;

/** GNOME's 104 of 128, with its rounder corner; the 32 a desktop entry gets is nearer its edge. */
const LINUX_CLEAR = { 32: 2, 128: 12, 256: 24, 1024: 96 } as const;
const LINUX_CORNER = 210 / 832;

/**
 * macOS's body by canvas, from Apple's app icon template for macOS 11 to 15
 * (macOS-11-Sketch.dmg of developer.apple.com/design/resources, read
 * 2026-12-27 in the Wayback Machine's copy): 824 at 100 of 1024 with a corner of
 * 185.4, 412 at 50, 206 at 25, 104 at 12, 52 at 6, 28 at 2 and 14 at 1, and
 * under it a black shadow at 30%, 10 of 1024 down and blurred by 10.
 */
const MAC_CLEAR = { 16: 1, 32: 2, 64: 6, 128: 12, 256: 25, 512: 50, 1024: 100 } as const;
const MAC_CORNER = 185.4 / 824;
const MAC_SHADOW = 10 / 1024;
type MacSize = keyof typeof MAC_CLEAR;

/** The touch icon: the plate from edge to edge, because the system rounds it itself. */
function fullBleed(size: number): string {
  return svg(
    size,
    size,
    `<path d="M0 0h${size}v${size}h-${size}z" fill="${PLATE}"/>${greatCord(size / 1024, 0)}`,
  );
}

/** An image takes no colour from its page, so it asks for the scheme itself. */
const BOTH_INKS = `path{fill:${DAY_INK}}@media (prefers-color-scheme:dark){path{fill:${NIGHT_INK}}}`;

/** The cut for `grid` in a box of `box`. */
function fitted(box: number, grid: number, id: string): string {
  const scale = box === grid ? "" : ` transform="scale(${+(box / grid).toFixed(6)})"`;
  return `<path id="${id}"${scale} d="${outline(`cut-${grid}`)}"/>`;
}

/**
 * The browser tab: the bare mark in the cut for the pixels it gets, 16 at 100%,
 * 20 at 125%, 24 at 150%, 28 at 175% and 32 at 200%. Chromium tells an image
 * nothing of the display and draws a tab's icon at its size in pixels, so the
 * width decides; WebKit draws it at 16 and tells the resolution.
 */
function favicon(): string {
  const at = (grid: number, from: number, to: number) =>
    `@media (width:${grid}px),(min-resolution:${from}dppx) and (max-resolution:${to}dppx){#c16{display:none}#c${grid}{display:inline}}`;
  return svg(
    16,
    16,
    `<title>Swarm</title><style>${BOTH_INKS}#c20,#c24,#c28,#c32{display:none}` +
      `${at(20, 1.2, 1.3)}${at(24, 1.45, 1.55)}${at(28, 1.7, 1.8)}${at(32, 1.95, 2.05)}</style>` +
      [16, 20, 24, 28, 32].map((grid) => fitted(16, grid, `c${grid}`)).join(""),
  );
}

/** The site header's mark, 24 px: its page asks for a cut by name (`srcset` in site/_template.html) and gets the one for 100% without. */
function header(): string {
  return svg(
    24,
    24,
    `<title>Swarm</title><style>${BOTH_INKS}path:not(#x1,:target),svg:has(:target) #x1:not(:target){display:none}</style>` +
      [24, 30, 36, 42, 48].map((grid) => fitted(24, grid, `x${grid / 24}`)).join(""),
  );
}

/** The word with its capital `height` high and the top of it at `y`. */
function word(x: number, y: number, height: number): string {
  return `<path transform="translate(${x} ${y}) scale(${+(height / 697).toFixed(6)})" d="${outline("word")}"/>`;
}

/** The link preview: the word as far from the top as the last line of text from the foot. */
function card(): string {
  const edge = 84;
  return svg(
    1200,
    630,
    `<path d="M0 0h1200v630h-1200z" fill="${PLATE}"/>${greatCord(0.9, 492, -120)}` +
      `<g fill="${NIGHT_INK}">${word(edge, edge, 85)}` +
      `<path transform="translate(${edge} ${630 - edge - 50}) scale(0.034)" d="${outline("line")}"/></g>`,
  );
}

/** The README's banner: the word on `paper`, and the cord on a plate of its own. */
function banner(paper: string, ink: string): string {
  const height = 84;
  return svg(
    1200,
    360,
    `<title>Swarm</title><path d="M0 0h1200v360h-1200z" fill="${paper}"/>` +
      `<svg x="640" width="560" height="360"><path d="M0 0h560v360h-560z" fill="${PLATE}"/>${greatCord(0.64, -48, -84)}</svg>` +
      `<g fill="${ink}">${word(48, 360 - 48 - height, height)}</g>`,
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

/** What a PNG's row filter expects of a byte from the one on its left, the one above and the one above that. */
function guess(filter: number, left: number, up: number, corner: number): number {
  if (filter === 1) return left;
  if (filter === 2) return up;
  if (filter === 3) return (left + up) >> 1;
  if (filter !== 4) return 0;
  const [a, b, c] = [
    Math.abs(up - corner),
    Math.abs(left - corner),
    Math.abs(left + up - 2 * corner),
  ];
  if (a <= b && a <= c) return left;
  return b <= c ? up : corner;
}

/** The left, upper and upper left neighbour of byte `i` in row `y`, 0 outside the picture. */
function around(rows: Buffer, stride: number, step: number, y: number, i: number) {
  const here = y * stride + i;
  const [inside, below] = [i >= step, y > 0];
  return [
    inside ? (rows[here - step] ?? 0) : 0,
    below ? (rows[here - stride] ?? 0) : 0,
    inside && below ? (rows[here - stride - step] ?? 0) : 0,
  ] as const;
}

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
    const filter = raw[y * (stride + 1)] ?? 0;
    for (let i = 0; i < stride; i++) {
      rows[y * stride + i] =
        (raw[y * (stride + 1) + 1 + i] ?? 0) +
        guess(filter, ...around(rows, stride, colours, y, i));
    }
  }
  if (colours === 4) return { width, height, rgba: rows };
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let i = 0; i < width * height; i++) rows.copy(rgba, i * 4, i * 3, i * 3 + 3);
  return { width, height, rgba };
}

/** RGBA always, which tauri-codegen requires of an icon. Each row has the filter that leaves it the least. */
function writePng({ width, height, rgba }: Picture): Buffer {
  const chunk = (type: string, inside: Buffer) => {
    const out = Buffer.alloc(inside.length + 12);
    out.writeUInt32BE(inside.length);
    out.write(type, 4, "latin1");
    inside.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, inside.length + 8)), inside.length + 8);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 6], 8);
  const stride = width * 4;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const tries = [0, 1, 2, 3, 4].map((filter) => {
      const row = Buffer.alloc(stride + 1, filter);
      let rest = 0;
      for (let i = 0; i < stride; i++) {
        const left = (rgba[y * stride + i] ?? 0) - guess(filter, ...around(rgba, stride, 4, y, i));
        row[i + 1] = left;
        rest += Math.abs((left << 24) >> 24);
      }
      return { row, rest };
    });
    rows.push(tries.reduce((best, one) => (one.rest < best.rest ? one : best)).row);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })),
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
        entry(type, Buffer.concat([0, 1, 2].map((k) => pack(channel(only(picture, size), k))))),
        entry(mask, channel(only(picture, size), 3)),
      ]),
      ...Object.entries(ICNS_PNG).map(([type, size]) => entry(type, writePng(only(picture, size)))),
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

/** The icon drawn on each canvas of `clear`. */
async function icons<Size extends number>(
  clear: Readonly<Record<Size, number>>,
  corner: number,
  shadow: (size: number) => number = () => 0,
): Promise<ReadonlyMap<number, Picture>> {
  const drawn = new Map<number, Picture>();
  for (const [name, edge] of Object.entries<number>(clear)) {
    const size = Number(name);
    drawn.set(size, await draw(icon(size, edge, corner, shadow(size)), size));
  }
  return drawn;
}

function only(from: ReadonlyMap<number, Picture>, size: number): Picture {
  const found = from.get(size);
  if (found === undefined) throw new Error(`No picture of ${size}.`);
  return found;
}

const windows = await icons(WINDOWS_CLEAR, WINDOWS_CORNER);
const linux = await icons(LINUX_CLEAR, LINUX_CORNER);
// Under 128 the template's shadow is less than a pixel.
const mac = await icons(MAC_CLEAR, MAC_CORNER, (size) => (size < 128 ? 0 : size * MAC_SHADOW));
const touch = writePng(await draw(fullBleed(180), 180));

/** The sign's paths, one for each cut that src/styles/shell.css can choose. */
let rail = readFileSync(resolve(root, RAIL), "utf8");
for (const grid of [16, 20, 24, 28, 32]) {
  const sign = new RegExp(`(<path[^>]*className="cut-${grid}"[^>]*\\sd=")[^"]+`);
  if (!sign.test(rail)) throw new Error(`${RAIL} has no path of the class "cut-${grid}".`);
  rail = rail.replace(sign, `$1${outline(`cut-${grid}`)}`);
}

const files: Readonly<Record<string, string | Buffer>> = {
  "src-tauri/icons/icon.ico": writeIco([...windows.values()]),
  "src-tauri/icons/icon.icns": writeIcns(mac),
  "src-tauri/icons/icon.png": writePng(only(linux, 1024)),
  "src-tauri/icons/128x128@2x.png": writePng(only(linux, 256)),
  "src-tauri/icons/128x128.png": writePng(only(linux, 128)),
  "src-tauri/icons/32x32.png": writePng(only(linux, 32)),
  "src/assets/favicon.svg": favicon(),
  "src/assets/icon-32.png": writePng(only(windows, 32)),
  "src/assets/apple-touch-icon.png": touch,
  "site/favicon.svg": favicon(),
  "site/favicon.ico": writeIco([16, 32, 48].map((size) => only(windows, size))),
  "site/mark.svg": header(),
  "site/apple-touch-icon.png": touch,
  "site/og.png": writePng(await draw(card(), 1200, 630)),
  ".github/readme/hero-light.svg": banner(PAPER, DAY_INK),
  ".github/readme/hero-dark.svg": banner(PLATE, NIGHT_INK),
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
