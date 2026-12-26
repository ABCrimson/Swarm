// Two `can_use_tool` asks under one request id, the second while the first
// is open; the turn waits for the answer to the second.
// Synthetic sequence in 2.1.281 frame shapes.
import { randomUUID } from "node:crypto";

export default async function askReusedId(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  const askId = randomUUID();
  const ask = (name) =>
    f.canUseTool(askId, {
      toolName: "Write",
      input: { file_path: `C:\\probe\\${name}.txt`, content: "x" },
      toolUseId: `toolu_01Reused_${name}`,
      description: `${name}.txt`,
    });
  cli.emit(f.init(), f.status(), f.messageStart({ turn }), ask("first"), ask("second"));
  const answer = await cli.answer(askId);
  cli.emit(
    f.toolResults([{ id: answer.response.toolUseID, content: "ok" }]),
    f.result({ turn, result: "DONE", numTurns: 2 }),
  );
  cli.lifecycle(turn, "completed");
}
