// A CLI that reads every message and says nothing of it, not even a
// lifecycle frame.
export default async function messageUnanswered(cli) {
  await cli.hang();
}
