// A `can_use_tool` ask whose answer the CLI reads only in part: an allow
// repeats the ask's input, here 4 MiB, so most of it stays with the host.
// The first chunk stops the reading for good. Then the CLI says "HALF",
// or, for the prompt "end", ends its turn as if the answer were whole, or,
// for "again", asks something else under the same id and then reads on. For
// "take" it reads the whole answer and says nothing of it.
// Synthetic sequence in 2.1.281 frame shapes.
import { randomUUID } from "node:crypto";

const WRITE = {
  id: "toolu_01HalfReadWrite",
  name: "Write",
  input: { file_path: "C:\\probe\\half.txt", content: "x".repeat(4 * 1024 * 1024) },
};

const ASK = {
  toolName: WRITE.name,
  input: WRITE.input,
  toolUseId: WRITE.id,
  description: "half.txt",
};

export default async function askHalfRead(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  const askId = randomUUID();
  // After the harness's own listener.
  process.stdin.once("data", () => {
    if (turn.text === "take") {
      return;
    }
    process.stdin.pause();
    if (turn.text === "again") {
      cli.emit(f.canUseTool(askId, { ...ASK, input: { command: "ls" }, toolName: "Bash" }));
      setTimeout(() => process.stdin.resume(), 100);
      return;
    }
    cli.emit(
      ...(turn.text === "end" ? [f.result({ turn, result: "DONE" })] : f.textBlock(1, "HALF")),
    );
  });
  // A paused stdin keeps no process alive.
  setInterval(() => {}, 1000);
  cli.emit(f.init(), f.status(), f.messageStart({ turn }), f.canUseTool(askId, ASK));
  await cli.hang();
}
