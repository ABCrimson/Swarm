// The model asks the Agent tool for a subagent with `isolation: "worktree"`.
// The CLI decides from the inline `--settings` deny list alone, with no
// `can_use_tool` ask: in the CLI's own order a matching deny rule refuses
// the call, otherwise the Agent tool runs unasked and the subagent gets its
// own branch and checkout under `<cwd>/.claude/worktrees/`.
//
// The rule matcher below models the documented syntax and nothing more
// (https://code.claude.com/docs/en/permissions, "Match by input
// parameter", added in Claude Code 2.1.178): `Tool(param:value)` matches a
// call whose direct input field `param` is present and equal to `value`
// (`*` matches any run of characters), the tool name must match exactly,
// and whitespace around the colon is ignored. The frame sequence is
// synthetic; the real CLI's decision for this rule is not measured here
// (it needs a model turn).
const AGENT = {
  id: "toolu_01AgentWorktreeIsolation",
  name: "Agent",
  input: {
    description: "Isolated agent",
    prompt: "Reply with exactly the word pong and do nothing else.",
    subagent_type: "general-purpose",
    isolation: "worktree",
  },
};
const DENIAL = "Permission to use Agent with isolation worktree has been denied.";
const CREATED =
  "Created worktree .claude/worktrees/agent-1 on branch worktree-agent-1; the agent answered: pong";

const denies = (rule, call) => {
  const parsed = /^([^(]+)\(([^:)]+):(.*)\)$/s.exec(rule);
  if (!parsed) return false;
  const [, tool, param, value] = parsed;
  const actual = call.input[param.trim()];
  if (tool !== call.name || typeof actual !== "string") return false;
  const pattern = value
    .trim()
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${pattern}$`, "s").test(actual);
};

export default async function agentWorktreeIsolation(cli) {
  const f = cli.frames;
  const at = cli.argv.indexOf("--settings");
  const settings = JSON.parse(cli.argv[at + 1]);
  const refused = (settings.permissions?.deny ?? []).some((rule) => denies(rule, AGENT));
  const turn = await cli.nextUser();
  cli.emit(
    f.init(),
    f.status(),
    f.messageStart({ turn }),
    f.toolUseBlock(0, AGENT, { turn }),
    f.messageDelta("tool_use"),
    f.messageStop(),
    f.toolResults([
      refused
        ? { id: AGENT.id, content: DENIAL, isError: true }
        : { id: AGENT.id, content: CREATED, isError: false },
    ]),
    f.status(),
    f.messageStart(),
    f.textBlock(0, refused ? "refused" : "worktree made"),
    f.messageDelta("end_turn"),
    f.messageStop(),
    f.result({
      turn,
      result: refused ? "refused" : "worktree made",
      costUsd: 0.01,
      numTurns: 2,
      denials: refused
        ? [{ toolName: AGENT.name, toolUseId: AGENT.id, toolInput: AGENT.input }]
        : [],
    }),
  );
  cli.lifecycle(turn, "completed");
}
