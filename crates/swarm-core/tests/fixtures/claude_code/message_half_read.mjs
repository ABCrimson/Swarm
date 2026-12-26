// A CLI without `command_lifecycle` frames that reads a long message only in
// part. One that begins with "Work" gets a block at once, as if it were
// whole; for one that begins with "Other", that block names another message.
// Once `swarm-fake-claude.release` exists in its working directory the
// CLI exits, which fails the host's write, and leaves a process that holds
// its stdout, so the host sees no end of the session. That process ends with
// the working directory. Synthetic: no capture.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";

export const config = { capabilities: null };

const HOLDER = `
  const { existsSync } = require("node:fs");
  setInterval(() => existsSync(process.argv[1]) || process.exit(), 100);
  setTimeout(() => process.exit(), 60_000);
`;

const chunk = () => new Promise((resolve) => process.stdin.once("data", resolve));

export default async function messageHalfRead(cli) {
  const f = cli.frames;
  // After the harness's own listener: the chunk with `initialize` is answered.
  await chunk();
  const part = String(await chunk());
  process.stdin.pause();
  const of = part.includes('"text":"Other') ? { turn: { uuid: "another-message" } } : undefined;
  if (of || part.includes('"text":"Work')) {
    cli.emit(f.init(), f.status(), f.messageStart(of), f.textBlock(0, "HALF", of));
  }
  const poll = setInterval(() => {
    if (!existsSync("swarm-fake-claude.release")) return;
    clearInterval(poll);
    const holder = spawn(process.execPath, ["-e", HOLDER, process.cwd()], {
      cwd: tmpdir(),
      detached: true,
      stdio: ["ignore", "inherit", "ignore"],
      windowsHide: true,
    });
    holder.once("spawn", () => cli.exit(0));
  }, 20);
  // Neither a paused stdin nor the wait for the spawn keeps a process alive.
  setInterval(() => {}, 1000);
  await cli.hang();
}
