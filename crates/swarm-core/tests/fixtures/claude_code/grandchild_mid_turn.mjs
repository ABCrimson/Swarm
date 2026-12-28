// A turn that starts a sleeping grandchild in a shell, the way a Bash tool
// call leaves a process running under the CLI, and never finishes. The CLI
// ignores stdin EOF, so only a kill of its process tree ends both.
// Once the grandchild runs, it writes `{"pid":<cli pid>,"grandchild":<pid>}`
// to `pids.json` in the working directory, and the CLI streams the turn's
// first delta. Synthetic: no capture.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const config = { ignoreStdinEof: true };

const SHELL = fileURLToPath(new URL("../proc/shell.mjs", import.meta.url));

export default async function grandchildMidTurn(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  const pids = resolve("pids.json");
  const command = [SHELL, "sleep", pids, String(process.pid)];
  spawn(process.execPath, [SHELL, "run", ...command], { stdio: "ignore", windowsHide: true });
  while (!existsSync(pids)) await sleep(20);
  cli.emit(
    f.init(),
    f.status(),
    f.messageStart({ turn }),
    f.blockStart(0, { type: "text", text: "" }),
    f.textDelta(0, "Running a long command"),
  );
  // A pending timer keeps the event loop alive once stdin is gone.
  setInterval(() => {}, 60_000);
  await cli.hang();
}
