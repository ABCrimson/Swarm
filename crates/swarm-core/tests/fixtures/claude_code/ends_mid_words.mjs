// A turn that ends while a block streams. One text block completes, a second
// streams half a sentence, and the prompt says what comes then:
// - "crash": the CLI dies.
// - "hang": nothing more, so only the host ends the turn.
// - "receipt": an error result, and no message that holds the words.
// - "api_error": a synthetic message about the lost connection, then its result.
// - "between": the model's message of another kind, then the one that holds the
//   words. No CLI was seen to do so.
// - "interrupt": the CLI writes what it had said as a message of its own once
//   it is interrupted, as 2.1.358 does (live session, 2026-12-26).
// - "repeats": the same, in a message that the CLI marks as its own.
// - "retry": the CLI makes its request again, which streams from the first
//   block on, and dies in it.
// - "thinking", "tool": a crash, but in a thinking block or a tool's input.
// Synthetic sequences in 2.1.281 frame shapes.
const HALF = "There are forty-tw";
const LOST = "API Error: Connection closed mid-response";

export default async function endsMidWords(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  const [first, delta] = {
    thinking: [{ type: "thinking", thinking: "", signature: "" }, f.thinkingDelta],
    tool: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }, f.inputJsonDelta],
  }[turn.text] ?? [{ type: "text", text: "" }, f.textDelta];
  cli.emit(
    f.init(),
    f.status(),
    f.messageStart({ turn }),
    f.textBlock(0, "I will count.", { turn }),
    f.blockStart(1, first),
    delta(1, HALF.slice(0, 10)),
    delta(1, HALF.slice(10)),
  );
  const failed = { turn, subtype: "error_during_execution", isError: true };
  switch (turn.text) {
    case "hang":
      return cli.hang();
    case "retry":
      cli.emit(f.blockStart(0, first), delta(0, "There were"));
      return cli.exit(3);
    case "receipt":
      cli.emit(f.result({ ...failed, errors: ["Overloaded"] }));
      return cli.hang();
    case "api_error":
      cli.emit(
        f.assistant([{ type: "text", text: LOST }], { turn, model: "<synthetic>" }),
        f.result({ turn, isError: true, result: LOST, terminalReason: "api_error" }),
      );
      return cli.hang();
    case "between":
      cli.emit(
        f.assistant([{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }], { turn }),
        f.assistant([{ type: "text", text: HALF }], { turn }),
        f.result({ turn }),
      );
      return cli.hang();
    case "interrupt":
    case "repeats": {
      await cli.interrupted();
      const own = turn.text === "repeats" ? { model: "<synthetic>" } : {};
      cli.emit(
        f.assistant([{ type: "text", text: HALF }], { turn, ...own }),
        f.result({ ...failed, terminalReason: "aborted_streaming" }),
      );
      return cli.hang();
    }
    default:
      return cli.exit(3);
  }
}
