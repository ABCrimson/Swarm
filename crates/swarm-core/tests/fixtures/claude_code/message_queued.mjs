// A CLI that has the message and puts it in its queue, and says no more.
export default async function messageQueued(cli) {
  await cli.nextUser({ start: false });
  await cli.hang();
}
