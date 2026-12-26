// A CLI that dies with its `can_use_tool` ask open: no result, no
// withdrawal, exit code 3.
// Synthetic sequence in 2.1.281 frame shapes.
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";

const WRITE = {
  id: "toolu_01CrashedWrite",
  name: "Write",
  input: { file_path: "C:\\probe\\crashed.txt", content: "x" },
};

export default async function askThenCrash(cli) {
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
      description: "crashed.txt",
    }),
  );
  await setImmediate();
  cli.exit(3);
}
