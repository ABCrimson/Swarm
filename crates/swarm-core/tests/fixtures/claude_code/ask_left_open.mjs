// A turn that ends with its `can_use_tool` ask still open: the result
// follows the ask at once, and nothing withdraws the ask.
// Synthetic sequence in 2.1.281 frame shapes.
import { randomUUID } from "node:crypto";

const WRITE = {
  id: "toolu_01LeftOpenWrite",
  name: "Write",
  input: { file_path: "C:\\probe\\left-open.txt", content: "x" },
};

export default async function askLeftOpen(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  cli.emit(
    f.init(),
    f.status(),
    f.messageStart({ turn }),
    f.toolUseBlock(0, WRITE, { turn }),
    f.canUseTool(randomUUID(), {
      toolName: WRITE.name,
      input: WRITE.input,
      toolUseId: WRITE.id,
      description: "left-open.txt",
    }),
    f.result({ turn, result: "DONE" }),
  );
  cli.lifecycle(turn, "completed");
}
