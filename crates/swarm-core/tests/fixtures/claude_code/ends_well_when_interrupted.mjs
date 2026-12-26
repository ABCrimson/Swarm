// The interrupt comes when the turn is all but done: the CLI takes it, and
// ends the turn well.
// Synthetic sequence in 2.1.281 frame shapes.
export default async function endsWellWhenInterrupted(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  cli.emit(f.init(), f.status(), f.messageStart({ turn }));
  await cli.interrupted();
  cli.emit(f.result({ turn, result: "DONE" }));
  await cli.hang();
}
