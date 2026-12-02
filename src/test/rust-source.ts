// Readers for the Rust core source, shared by the Rust ↔ Zod contract tests
// (`#lib/agent-events.contract.test.ts`, `#lib/event-payloads.contract.test.ts`).
// They parse the source text itself, so a struct or enum that changes on the
// Rust side fails a test instead of dropping events in the webview.

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A Rust core source file, resolved from the repository root vitest runs in. */
export function source(path: string): string {
  return readFileSync(join(process.cwd(), "crates/swarm-core/src", path), "utf8");
}

/** The body of `pub <kind> <name> { … }` — doc comments and attributes stripped. */
function body(src: string, kind: "struct" | "enum", name: string): string[] {
  const start = src.search(new RegExp(String.raw`pub ${kind} ${name} \{`));
  if (start === -1) throw new Error(`pub ${kind} ${name} not found`);
  const open = src.indexOf("{", start);
  const close = src.indexOf("\n}", open);
  return src
    .slice(open + 1, close)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("//") && !line.startsWith("#["));
}

const camel = (snake: string) => snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** `PascalCase` to `snake_case`, as serde's `rename_all = "snake_case"` spells a variant. */
const snake = (pascal: string) => pascal.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();

/** The `rename_all` rule of the `#[serde(…)]` attribute directly above `pub <kind> <name> {`. */
export function renameAll(src: string, kind: "struct" | "enum", name: string): string | undefined {
  return new RegExp(
    String.raw`#\[serde\([^)\n]*\brename_all = "([^"]+)"[^)\n]*\)\]\s*pub ${kind} ${name} \{`,
  ).exec(src)?.[1];
}

/** Each serde field name (camelCase) mapped to its Rust type. */
export function structFields(src: string, name: string): Map<string, string> {
  return new Map(
    body(src, "struct", name).flatMap((line) => {
      const match = /^pub (\w+): (.+),$/.exec(line);
      return match?.[1] && match[2] ? [[camel(match[1]), match[2]]] : [];
    }),
  );
}

/** The snake_case variant names of a fieldless enum. */
export function enumVariants(src: string, name: string): string[] {
  return body(src, "enum", name).flatMap((line) => {
    const match = /^([A-Z]\w*),$/.exec(line);
    return match?.[1] ? [snake(match[1])] : [];
  });
}

/** `SwarmEvent`'s tuple variants as event type (snake_case) mapped to payload struct name. */
export function eventPayloadStructs(src: string): Map<string, string> {
  return new Map(
    body(src, "enum", "SwarmEvent").flatMap((line) => {
      const match = /^([A-Z]\w*)\((\w+)\),$/.exec(line);
      return match?.[1] && match[2] ? [[snake(match[1]), match[2]]] : [];
    }),
  );
}
