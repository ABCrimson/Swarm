import { expect, it } from "vitest";
import { nextWorkerName } from "#lib/worker-name";

it.for([
  [[], "Worker 1"],
  [["Worker 1", "Worker 3"], "Worker 2"],
  [["Lint Fixer", undefined], "Worker 1"],
  [["Worker 2", "Worker 1"], "Worker 3"],
] as const)("after %j comes %s", ([names, next]) => {
  expect(nextWorkerName(names)).toBe(next);
});
