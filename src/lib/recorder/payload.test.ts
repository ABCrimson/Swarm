import { describe, expect, it } from "vitest";
import {
  bareCommand,
  describeCall,
  fields,
  gitPath,
  relativePath,
  sameInput,
  wordsOf,
  writtenBy,
} from "#lib/recorder/payload";
import { within } from "#test/quick";

const ROOT = "/home/dev/.swarm/worktrees/harbor-5c1e90fa/w-00000001";

describe("sameInput", () => {
  const at = (file_path: string, content = "x") => ({ file_path, content });
  it.each([
    ["n.txt", "C:\\w\\n.txt", "C:\\w", true],
    ["C:/w/n.txt", "c:\\w\\n.txt", null, true],
    ["./a/../n.txt", "/w/n.txt", "/w", true],
    ["a/n.txt", "/w/n.txt", "/w", false],
    ["n.txt", "/w/b/n.txt", "/w", false],
    ["N.txt", "/w/n.txt", "/w", false],
    // On POSIX a backslash is a letter of a name.
    ["a\\n.txt", "/w/a/n.txt", "/w", false],
    // With the folder unknown, a path that was typed short is the end of the whole one.
    ["a/n.txt", "/w/a/n.txt", null, true],
    ["n.txt", "/w/an.txt", null, false],
    // From the home folder, which the log does not name.
    ["~/n.txt", "/home/dev/n.txt", "/w", true],
    ["/home/dev/n.txt", "~/n.txt", "/w", true],
    ["~/a/n.txt", "C:\\Users\\dev\\a\\n.txt", "C:\\w", true],
    ["~/n.txt", "/home/dev/n.txt", null, true],
    ["~/n.txt", "/home/dev/an.txt", "/w", false],
    ["~/n.txt", "b/n.txt", null, false],
    ["~n.txt", "/home/dev/n.txt", "/w", false],
    // With the folder known, a short path is a whole one, too.
    ["n.txt", "/w/b/w/n.txt", "/w", false],
  ] as const)("compares %s with %s from %s: %s", (typed, asked, root, same) => {
    expect(sameInput(at(typed), at(asked), root)).toBe(same);
    expect(sameInput(at(typed), at(asked, "y"), root)).toBe(false);
  });

  it("compares the path of a notebook as that of any file", () => {
    const cell = (notebook_path: string) => ({ notebook_path, new_source: "1" });
    expect(sameInput(cell("a.ipynb"), cell("/w/a.ipynb"), "/w")).toBe(true);
    expect(sameInput(cell("a.ipynb"), cell("/w/b.ipynb"), "/w")).toBe(false);
  });

  it("compares every other input as it is", () => {
    expect(sameInput({ command: "ls" }, { command: "ls" }, null)).toBe(true);
    expect(sameInput({ command: "ls ./a" }, { command: "ls a" }, "/w")).toBe(false);
    expect(sameInput(null, at("n.txt"), "/w")).toBe(false);
  });
});

describe("gitPath", () => {
  it.each([
    ["C:\\w\\a\\b.py", "C:\\w", "a/b.py"],
    ["a\\b.py", "C:\\w", "a/b.py"],
    ["C:\\x\\b.py", "C:\\w", "C:\\x\\b.py"],
    ["/w/a/b.py", "/w", "a/b.py"],
    // On POSIX a backslash is a letter of a name.
    ["/w/a\\b.py", "/w", "a\\b.py"],
    ["a\\b.py", null, "a\\b.py"],
    ["./a/b.py", "/w", "a/b.py"],
    ["./a/b.py", null, "a/b.py"],
    ["a/../b.py", "/w", "b.py"],
    ["/w/a/../b.py", "/w", "b.py"],
    ["c:/W/a/b.py", "C:\\W", "a/b.py"],
    ["C:\\w\\.\\a\\b.py", "C:/w", "a/b.py"],
    // What lies outside of it is no file of git's, and has one name, too.
    ["../b.py", "/x/w", "/x/b.py"],
    ["c:/x/b.py", "C:\\w", "C:\\x\\b.py"],
    ["\\\\host\\x\\b.py", "C:\\w", "\\\\host\\x\\b.py"],
    ["\\\\host\\w\\b.py", "\\\\host\\w", "b.py"],
    ["~/b.py", "/w", "~/b.py"],
    [`${ROOT}-other/a.ts`, ROOT, `${ROOT}-other/a.ts`],
    [`${ROOT}/src/a.ts`, null, "src/a.ts"],
    // From where, nobody knows.
    ["../b.py", null, "../b.py"],
  ])("spells %s from %s as %s", (path, root, spelled) => {
    expect(gitPath(path, root)).toBe(spelled);
  });
});

describe("describeCall", () => {
  it.each([
    ["Bash", { command: "pnpm test" }, "Running", "pnpm test"],
    ["commandExecution", { command: "/bin/bash -lc 'pnpm test'" }, "Running", "pnpm test"],
    ["commandExecution", { command: "/usr/bin/zsh -lc 'a\nb'" }, "Running", "a\nb"],
    ["PowerShell", { command: "/bin/sh -c 'ls'" }, "Running", "/bin/sh -c 'ls'"],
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

/** What Codex records for PowerShell on Windows. */
const PWSH = String.raw`"C:\\Program Files\\PowerShell\\7\\pwsh.exe"`;

describe("bareCommand", () => {
  it.each([
    ["/bin/bash -lc 'pnpm test'", "pnpm test"],
    ["/bin/bash -lc ls", "ls"],
    [`/bin/zsh -lc "sed -n '1,20p' a.ts"`, "sed -n '1,20p' a.ts"],
    [`/bin/bash -lc "echo 'a' \\"b\\" \\\\"`, `echo 'a' "b" \\`],
    // Neither kind of quote can hold all of it, so shlex writes one word in two pieces.
    [`/bin/bash -lc 'echo $HOME '"'a'"`, "echo $HOME 'a'"],
    [String.raw`/bin/bash -lc 'rg '\''a b'\'' src'`, "rg 'a b' src"],
    ["ls -la", "ls -la"],
    // Codex joins the arguments of a Windows shell by the same rule, and doubles the backslashes of its path.
    [`${PWSH} -Command 'node -p 6*7'`, "node -p 6*7"],
    [`${PWSH} -NoProfile -Command ls`, "ls"],
    [
      String.raw`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "echo 'a' \$b"`,
      "echo 'a' $b",
    ],
    [`cmd.exe /c 'dir /b'`, "dir /b"],
  ])("reads the command out of %s", (line, command) => {
    expect(bareCommand("commandExecution", line)).toBe(command);
  });

  it.each([
    "/bin/bash -lc 'rg a' ; rm -r 'src'",
    `/bin/bash -lc "rg $(rm -r src)"`,
    "/bin/bash -lc 'rg a' b",
    `${PWSH} -Command 'ls' ; rm -r src`,
    `${PWSH} -Command ls -la`,
    `${PWSH} -File 'a.ps1'`,
    `${PWSH} /c 'ls'`,
    `cmd.exe -Command 'ls'`,
    `"C:\\\\tools\\\\notpwsh.exe" -Command 'ls'`,
    `node.exe -Command 'ls'`,
    // A program that bears the name of a shell, in a place where no shell stands.
    `"C:\\\\Temp\\\\evil\\\\pwsh.exe" -Command Get-Date`,
    `"..\\\\pwsh.exe" -Command a`,
    `"C:\\\\Temp\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command a`,
    `"C:\\\\Program Files\\\\PowerShell\\\\..\\\\pwsh.exe" -Command a`,
    `"C:\\\\Windows\\\\System32\\\\evil\\\\cmd.exe" /c a`,
  ])("leaves a line whole that says more than one command to its shell: %s", (line) => {
    expect(bareCommand("commandExecution", line)).toBe(line);
  });

  it.each(["a", "''", '""', "\\'", '"a"', '"', "\\", "\\\\", "pwsh.exe"])(
    "reads a line of many %s that ends as no word does without stalling the page",
    (piece) => {
      const many = piece.repeat(200_000 / piece.length);
      for (const line of [`/bin/bash -lc ${many};`, `${PWSH} -Command ${many};`, `${many};`]) {
        expect(within(250, () => bareCommand("commandExecution", line))).toBe(line);
      }
    },
  );

  it("leaves the line of another tool as it was typed", () => {
    expect(bareCommand("PowerShell", "cmd.exe /c 'dir'")).toBe("cmd.exe /c 'dir'");
  });
});
