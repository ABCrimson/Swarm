import { describe, expect, it } from "vitest";
import { describeCall, fields, relativePath, wordsOf, writtenBy } from "#lib/recorder/payload";

const ROOT = "/home/dev/.swarm/worktrees/harbor-5c1e90fa/w-00000001";

describe("describeCall", () => {
  it.each([
    ["Bash", { command: "pnpm test" }, "Running", "pnpm test"],
    ["commandExecution", { command: "/bin/bash -lc 'pnpm test'" }, "Running", "pnpm test"],
    ["commandExecution", { command: "/usr/bin/zsh -lc 'a\nb'" }, "Running", "a\nb"],
    ["Read", { file_path: `${ROOT}/src/a.ts` }, "Reading", "src/a.ts"],
    ["Edit", { file_path: `${ROOT}/src/a.ts` }, "Editing", "src/a.ts"],
    ["NotebookEdit", { notebook_path: "/n.ipynb" }, "Editing", "/n.ipynb"],
    ["fileChange", { changes: [{ path: `${ROOT}/a` }, { path: `${ROOT}/b` }] }, "Editing", "a, b"],
    ["Grep", { pattern: "x" }, "Searching For", "x"],
    ["WebSearch", { query: "x" }, "Searching For", "x"],
    ["WebFetch", { url: "https://example.com" }, "Fetching", "https://example.com"],
    ["Agent", { description: "Look" }, "Subagent", "Look"],
    ["Agent", null, "Subagent", ""],
    ["mcp__thing__do", undefined, "Using", "mcp__thing__do"],
  ])("%s %j", (name, input, verb, object) => {
    expect(describeCall(name, input, ROOT)).toEqual({ verb, object });
  });
});

describe("relativePath", () => {
  it.each([
    [`${ROOT}/src/a.ts`, ROOT, "src/a.ts"],
    [`${ROOT}/src/a.ts`, null, "src/a.ts"],
    [String.raw`C:\Users\dev\.swarm\worktrees\harbor\w-1\src\a.ts`, null, String.raw`src\a.ts`],
    [String.raw`C:\w\src\a.ts`, String.raw`C:\w`, String.raw`src\a.ts`],
    [`${ROOT}-other/a.ts`, ROOT, "a.ts"],
    ["/w-other/a.ts", "/w", "/w-other/a.ts"],
    ["/etc/hosts", ROOT, "/etc/hosts"],
  ])("%s under %s is %s", (path, root, relative) => {
    expect(relativePath(path, root)).toBe(relative);
  });
});

describe("writtenBy", () => {
  it("lists what a writing tool changes and nothing for a reading one", () => {
    expect(writtenBy("fileChange", { changes: [{ path: "a" }, { path: 3 }, null] })).toEqual(["a"]);
    expect(writtenBy("Write", { file_path: "a" })).toEqual(["a"]);
    expect(writtenBy("Write", {})).toEqual([]);
    expect(writtenBy("Read", { file_path: "a" })).toEqual([]);
  });
});

describe("wordsOf", () => {
  it.each([
    ["plain", "plain"],
    [{ text: "object" }, "object"],
    [[{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }], "a\nb"],
    [[{ type: "image" }], null],
    ["", null],
    [7, null],
  ])("%j says %j", (content, words) => {
    expect(wordsOf(content)).toBe(words);
  });
});

describe("fields", () => {
  it("reads nothing from what is not an object", () => {
    for (const value of [null, undefined, 3, "x"]) expect(fields(value).workerId).toBeUndefined();
  });
});
