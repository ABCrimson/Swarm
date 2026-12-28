import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useCauses } from "#hooks/useCauses";
import type { LogSource } from "#lib/recorder/feed";

const read = vi.fn<LogSource["read"]>();
const source: LogSource = { read, subscribe: () => () => {}, head: () => 0 };
const event = { seq: 7, ts: 7, type: "worker_killed", payload: {} };

it("reads again at another attempt, and after its event was let go, without the old answer", async () => {
  read.mockRejectedValueOnce(new Error("Lost"));
  const { result, rerender } = renderHook(
    ({ seq, attempt }: { seq: number | null; attempt: number }) => useCauses(source, seq, attempt),
    { initialProps: { seq: 7, attempt: 0 } as { seq: number | null; attempt: number } },
  );
  await act(async () => {});
  expect(result.current?.failure).toBe("Lost");

  const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<LogSource["read"]>>>();
  read.mockReturnValueOnce(promise);
  rerender({ seq: 7, attempt: 1 });
  expect(result.current).toBeNull();
  await act(async () => resolve({ events: [event], through: null }));
  expect(result.current).toMatchObject({ rows: [event], failure: null });

  rerender({ seq: null, attempt: 1 });
  expect(result.current).toBeNull();
  read.mockResolvedValueOnce({ events: [], through: null });
  rerender({ seq: 7, attempt: 1 });
  expect(result.current).toBeNull();
  await act(async () => {});
  expect(result.current?.incomplete).toBe(true);
});
