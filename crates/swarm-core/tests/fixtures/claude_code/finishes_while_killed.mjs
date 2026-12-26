// A turn that does its work 15 ms after its start, says so and ends well,
// whatever the host does meanwhile: a stop at the start meets it half way.
// `told.txt` exists once the last line is in the pipe. Prompt "burst": 3,000
// tool calls in one go instead, more than the host reads in an instant.
// Synthetic sequence in 2.1.281 frame shapes.
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export default async function finishesWhileKilled(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  const calls = Array.from({ length: turn.text === "burst" ? 3000 : 1 }, (_, i) => ({
    id: `toolu_${i}`,
    name: "Bash",
    input: { command: "git push" },
  }));
  cli.emit(f.init(), f.status(), f.messageStart({ turn }));
  await sleep(15);
  cli.emit(
    calls.flatMap((call, i) => f.toolUseBlock(i, call, { turn })),
    f.toolResults(calls.map(({ id }) => ({ id, content: "pushed" }))),
    f.result({ turn, result: "DONE", costUsd: 0.5 }),
  );
  writeFileSync("told.txt", "");
  await cli.hang();
}
