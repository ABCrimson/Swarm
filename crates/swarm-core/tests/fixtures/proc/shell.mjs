/**
 * Runs node in a shell of a shell, as an agent's Bash tool does: with the
 * shell that git brings, Git Bash on Windows.
 *
 * That puts a short-lived process between a shell and each program it starts,
 * so on Windows the parent of the inner shell is gone at once, and nothing
 * there finds the program by the numbers of parents. On Unix it stays in the
 * process group.
 *
 * Usage:
 *   node shell.mjs run <node args...>      run node so in the temporary directory,
 *       with this stdout
 *   node shell.mjs sleep <file> [<pid>]    what a test starts so: it writes its
 *       own pid to <file>, or `{"pid":<pid>,"grandchild":<own pid>}`, and sleeps
 *       until somebody ends it, for ten minutes at most
 */

import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const [mode, ...args] = process.argv.slice(2);

if (mode === "run") {
  const shellOfAShell = `alias.run=!f() { sh -c '"$@"; :' sh "$@"; }; f`;
  // Not in this directory, whose repository git may not know (WSL).
  spawn("git", ["-C", tmpdir(), "-c", shellOfAShell, "run", process.execPath, ...args], {
    stdio: ["ignore", "inherit", "ignore"],
    windowsHide: true,
  });
} else {
  const [file, pid] = args;
  // Written whole, then renamed, so a reader never sees half a file.
  const said = pid ? JSON.stringify({ pid: Number(pid), grandchild: process.pid }) : process.pid;
  writeFileSync(`${file}.tmp`, String(said));
  renameSync(`${file}.tmp`, file);
  setTimeout(() => {}, 600_000);
}
