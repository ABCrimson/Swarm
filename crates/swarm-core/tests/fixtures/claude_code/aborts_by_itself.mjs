// A turn that the CLI reports as aborted with its `can_use_tool` ask open,
// although this host sent no interrupt.
// Synthetic sequence in 2.1.281 frame shapes.
import { randomUUID } from "node:crypto";

export default async function abortsByItself(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  cli.emit(
    f.init(),
    f.status(),
    f.messageStart({ turn }),
    f.canUseTool(randomUUID(), {
      toolName: "Write",
      input: { file_path: "C:\\probe\\aborted.txt", content: "x" },
      toolUseId: "toolu_01AbortedWrite",
      description: "aborted.txt",
    }),
    f.result({
      turn,
      subtype: "error_during_execution",
      isError: true,
      terminalReason: "aborted_streaming",
    }),
  );
  await cli.hang();
}
