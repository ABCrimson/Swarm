// The turn before was closed by a lifecycle frame. Its text, its result and a
// result the host cannot read all come after the next turn started, and each
// names the message it belongs to.
// Synthetic: no capture has this order.
export default async function lateFrames(cli) {
  const f = cli.frames;
  const before = await cli.nextUser();
  cli.emit(f.init(), f.status(), f.messageStart({ turn: before }));
  cli.lifecycle(before, "completed");
  const turn = await cli.nextUser();
  cli.emit(
    f.textBlock(0, "OF THE TURN BEFORE", { turn: before }),
    f.result({ turn: before, result: "BEFORE", costUsd: 0.1 }),
    { type: "result", subtype: "success", duration_ms: "soon", user_message_uuid: before.uuid },
    f.textBlock(0, "OF THIS TURN", { turn }),
    f.result({ turn, result: "THIS", costUsd: 0.3 }),
  );
  await cli.hang();
}
