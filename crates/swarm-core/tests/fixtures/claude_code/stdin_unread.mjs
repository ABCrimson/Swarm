// A CLI that answers `initialize` and then reads nothing more, so a long
// message stays in the pipe half written. It lives until it is killed.
export default async function stdinUnread(cli) {
  // After the harness's own listener: the chunk with `initialize` is answered.
  process.stdin.once("data", () => process.stdin.pause());
  // A paused stdin keeps no process alive.
  setInterval(() => {}, 1000);
  await cli.hang();
}
