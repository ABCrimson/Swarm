// A CLI with a command behind it in a shell, which goes on when the CLI, whose
// stdin closed, has exited. The command has the CLI's stdout and writes
// `{"pid":<cli pid>,"grandchild":<pid>}` to `pids.json` in the working
// directory. Synthetic: no capture.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const shell = fileURLToPath(new URL("../proc/shell.mjs", import.meta.url));
const command = [shell, "sleep", resolve("pids.json"), String(process.pid)];
spawn(process.execPath, [shell, "run", ...command], {
  stdio: ["ignore", "inherit", "ignore"],
  windowsHide: true,
}).unref();
