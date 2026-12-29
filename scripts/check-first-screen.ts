/**
 * First screen weight: `pnpm check:first-screen`.
 *
 * Builds with the real vite.config.ts in memory (dist/ is untouched), for the
 * desktop and for the browser, and adds up, gzipped, what must arrive before
 * the first page paints: the chunk of `src/main.tsx`, every chunk it imports
 * statically, and their stylesheets. `src/boot.ts` loads that chunk, so the
 * walk starts there and not at index.html. Three things are not counted: the
 * small entry chunk of `src/boot.ts`, the opened page's own chunk (lazy, in
 * PageHost), and the fonts, which swap in.
 *
 * Fails when a build weighs more than its BASE and GROWTH together, or when a
 * chunk in LAZY is part of the first screen or no longer exists.
 */
import { resolve } from "node:path";
import { stderr } from "node:process";
import { styleText } from "node:util";
import { gzipSync } from "node:zlib";
import type { Rolldown } from "vite";
import { build } from "vite";

/** The first screen without the thread shell: bytes of gzipped JavaScript and CSS, by Vite mode. */
const BASE = { production: 217_043, web: 219_132 } as const;

/** What the way into the shell may add. */
const GROWTH = 2048;

/** Chunks that only a page, a panel or the way into the threads may load, each named after its module or its group in vite.config.ts. */
const LAZY = [
  "terminal",
  "graph",
  "Diagnostics",
  "ThreadShell",
  "Changes",
  "Files",
  "Commands",
] as const;

const root = resolve(import.meta.dirname, "..");
const failures: string[] = [];

async function bundle(mode: string): Promise<Rolldown.RolldownOutput["output"]> {
  const result = await build({
    root,
    configFile: resolve(root, "vite.config.ts"),
    mode,
    logLevel: "warn",
    build: { write: false, sourcemap: false, reportCompressedSize: false },
  });
  if (Array.isArray(result) || !("output" in result)) {
    throw new Error("Expected one build result.");
  }
  return result.output;
}

for (const mode of Object.keys(BASE) as (keyof typeof BASE)[]) {
  const files = new Map((await bundle(mode)).map((file) => [file.fileName, file]));
  const chunks = [...files.values()].filter((file) => file.type === "chunk");
  const main = chunks.find(({ facadeModuleId }) =>
    facadeModuleId?.replaceAll("\\", "/").endsWith("/src/main.tsx"),
  );
  if (main === undefined) throw new Error("No chunk starts at src/main.tsx.");

  /** Every file of the first screen; the set grows while it is walked. */
  const first = new Set([main.fileName]);
  for (const name of first) {
    const file = files.get(name);
    if (file?.type !== "chunk") continue;
    for (const next of [...file.imports, ...(file.viteMetadata?.importedCss ?? [])])
      first.add(next);
  }
  let js = 0;
  let css = 0;
  for (const name of first) {
    const file = files.get(name);
    if (file === undefined) throw new Error(`${name} is imported and was not built.`);
    const { length } = gzipSync(file.type === "chunk" ? file.code : file.source);
    if (file.type === "chunk") js += length;
    else css += length;
  }
  const total = js + css;
  const ceiling = BASE[mode] + GROWTH;
  console.log(
    `${mode}: ${total} bytes of ${ceiling} (JavaScript ${js}, CSS ${css}, ${first.size} files)`,
  );
  if (total > ceiling) failures.push(`${mode}: ${total - ceiling} bytes over ${ceiling}`);
  for (const name of LAZY) {
    const chunk = chunks.find((one) => one.name === name);
    if (chunk === undefined) failures.push(`${mode}: no chunk is named ${name} (update LAZY)`);
    else if (first.has(chunk.fileName)) failures.push(`${mode}: ${name} is on the first screen`);
  }
}

if (failures.length > 0) {
  console.error(styleText("red", "check:first-screen FAILED:", { stream: stderr }));
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(styleText("green", "check:first-screen OK"));
}
