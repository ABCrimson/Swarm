// A CLI whose start hook runs a command in a shell that does not end, so
// `initialize` is never answered. The command writes
// `{"pid":<cli pid>,"grandchild":<pid>}` to `pids.json` in the working
// directory. Synthetic: no capture.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const config = { initialize: "never" };

const shell = fileURLToPath(new URL("../proc/shell.mjs", import.meta.url));
const command = [shell, "sleep", resolve("pids.json"), String(process.pid)];
spawn(process.execPath, [shell, "run", ...command], { stdio: "ignore", windowsHide: true });
