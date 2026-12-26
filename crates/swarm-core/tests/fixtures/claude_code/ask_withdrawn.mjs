// A `can_use_tool` ask the CLI takes back itself (`control_cancel_request`)
// before the host answers; the turn then goes on and ends well.
// Synthetic sequence in 2.1.281 frame shapes.
import { randomUUID } from "node:crypto";

const WRITE = {
  id: "toolu_01WithdrawnWrite",
  name: "Write",
  input: { file_path: "C:\\probe\\withdrawn.txt", content: "x" },
};

export default async function askWithdrawn(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  const askId = randomUUID();
  cli.emit(
    f.init(),
    f.status(),
    f.messageStart({ turn }),
    f.toolUseBlock(0, WRITE, { turn }),
    f.canUseTool(askId, {
      toolName: WRITE.name,
      input: WRITE.input,
      toolUseId: WRITE.id,
      description: "withdrawn.txt",
    }),
    { type: "control_cancel_request", request_id: askId },
    f.toolResults([{ id: WRITE.id, content: "ok" }]),
    f.result({ turn, result: "DONE", numTurns: 2 }),
  );
  cli.lifecycle(turn, "completed");
}
