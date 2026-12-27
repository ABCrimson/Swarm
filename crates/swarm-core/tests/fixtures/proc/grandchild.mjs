#!/usr/bin/env node
/**
 * A hung provider that has started a sleeping grandchild in a shell, the way a
 * Bash tool call leaves a process running under the CLI
 * (crates/swarm-core/tests/proc_tree_stop.rs).
 *
 * Usage: node grandchild.mjs <pidfile> [clean]
 *
 * The grandchild writes `{"pid":<this pid>,"grandchild":<own pid>}` to
 * <pidfile> once it runs. Neither process ends on its own: this one ignores
 * stdin EOF, or with `clean` exits 0 at it, and the grandchild only sleeps.
 * SIGTERM keeps Node's default action (the process ends).
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SHELL = fileURLToPath(new URL("./shell.mjs", import.meta.url));

const command = [SHELL, "sleep", process.argv[2], String(process.pid)];
spawn(process.execPath, [SHELL, "run", ...command], { stdio: "ignore", windowsHide: true });

// A pending timer keeps the event loop alive once stdin is gone.
setInterval(() => {}, 60_000);
process.stdin.resume();
if (process.argv[3] === "clean") process.stdin.once("end", () => process.exit(0));
