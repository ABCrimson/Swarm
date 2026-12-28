import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Recorder as Surface } from "#components/recorder/Recorder";
import { type ViewDoors, ViewDoorsContext } from "#hooks/useViewDoors";
import { Recorder } from "#pages/Recorder";

const seen = vi.hoisted(() => ({ props: undefined as unknown, navigate: vi.fn() }));
vi.mock("#components/recorder/Recorder", () => ({
  Recorder: (props: unknown) => {
    seen.props = props;
    return null;
  },
}));
vi.mock("#hooks/useNavigate", () => ({ useNavigate: () => seen.navigate }));

type Props = React.ComponentProps<typeof Surface>;
const ID = "00000000-0000-4000-8000-00000000000a";
const doors = {
  back: vi.fn(),
  openThread: vi.fn(),
  openStep: vi.fn(),
  newThread: vi.fn(),
} satisfies ViewDoors;

beforeEach(() => vi.clearAllMocks());

describe("the ways out of the recorder", () => {
  it("lead to a thread and to New Thread beside the threads", () => {
    render(
      <ViewDoorsContext value={doors}>
        <Recorder />
      </ViewDoorsContext>,
    );
    const { onOpenWorker, onSpawn } = seen.props as Props;
    onOpenWorker(ID);
    onSpawn();
    expect(doors.openThread).toHaveBeenCalledExactlyOnceWith(ID);
    expect(doors.newThread).toHaveBeenCalledOnce();
    expect(seen.navigate).not.toHaveBeenCalled();
  });

  it("lead to Workers in the classic frame", () => {
    render(<Recorder />);
    const { onOpenWorker } = seen.props as Props;
    onOpenWorker(ID);
    expect(seen.navigate).toHaveBeenCalledExactlyOnceWith("workers");
  });
});
