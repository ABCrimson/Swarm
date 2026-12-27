// Two turns, each blocked on one `can_use_tool` ask that is too long for the
// session list (synthetic): the first turn's Write carries 360 KB of
// three-byte characters under a short reason, the second's a short
// content under a reason of 36 KB. Either answer ends the turn.
import { randomUUID } from "node:crypto";

export default async function largeAsk(cli) {
  const f = cli.frames;
  const asks = [
    { content: "語\n".repeat(90_000), decisionReason: "big.txt" },
    { content: "ok", decisionReason: "理".repeat(12_000) },
  ];
  for (const [round, { content, decisionReason }] of asks.entries()) {
    const turn = await cli.nextUser();
    const write = {
      id: `toolu_01LargeWrite${round}`,
      name: "Write",
      input: { content, file_path: "/work/big.txt" },
    };
    const askId = randomUUID();
    cli.emit(
      f.init(),
      f.messageStart({ turn }),
      f.toolUseBlock(0, write),
      f.canUseTool(askId, {
        toolName: "Write",
        input: write.input,
        toolUseId: write.id,
        decisionReason,
      }),
      f.messageDelta("tool_use"),
      f.messageStop(),
    );
    await cli.answer(askId);
    cli.emit(
      f.toolResults([{ id: write.id, content: "answered" }]),
      f.messageStart(),
      f.textBlock(0, "OK"),
      f.messageDelta("end_turn"),
      f.messageStop(),
      f.result({ turn, result: "OK", costUsd: 0.01 * (round + 1), numTurns: 2 }),
    );
    cli.lifecycle(turn, "completed");
  }
}
