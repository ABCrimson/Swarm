import { beforeEach, describe, expect, it, vi } from "vitest";
import { LINK_CHANNEL, type LinkState } from "#lib/transport";

const listen = vi.hoisted(() => vi.fn());
vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  listen,
}));

const { BACK_MS, GRACE_MS, useLink, watchLink } = await import("#store/link");

const lost: LinkState = { up: false, heardAt: 1_000, refused: false };
const up: LinkState = { up: true, heardAt: 9_000, refused: false };
const away = { kind: "away", heardAt: 1_000, refused: false };
const state = () => useLink.getState().link;
let say: (link: LinkState) => void;

describe("the link to the server", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useLink.setState(useLink.getInitialState());
    listen.mockReset().mockResolvedValue(() => {});
    watchLink();
    const [channel, handler] = listen.mock.calls[0] ?? [];
    expect(channel).toBe(LINK_CHANNEL);
    say = handler;
  });

  it("says nothing of a loss that is over before anybody could read it", () => {
    say(lost);
    // What sends by itself has to know it at once.
    expect(useLink.getState().up).toBe(false);
    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(state().kind).toBe("here");
    say(up);
    expect(useLink.getState().up).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(state().kind).toBe("here");
  });

  it("says that the server is away, then that it is back, and then nothing", () => {
    say(lost);
    vi.advanceTimersByTime(GRACE_MS);
    expect(state()).toEqual(away);
    say(up);
    expect(state()).toEqual({ kind: "back" });
    vi.advanceTimersByTime(BACK_MS);
    expect(state().kind).toBe("here");
  });

  it("says at once that the server refused the page, which no attempt mends", () => {
    say({ ...lost, refused: true });
    expect(state()).toEqual({ ...away, refused: true });
  });

  it("says no longer that the server is back as soon as it is lost again", () => {
    say(lost);
    vi.advanceTimersByTime(GRACE_MS);
    say(up);
    vi.advanceTimersByTime(BACK_MS - 1);
    say({ ...lost, heardAt: 20_000 });
    expect(state().kind).toBe("here");
    vi.advanceTimersByTime(GRACE_MS);
    expect(state()).toEqual({ ...away, heardAt: 20_000 });
  });

  it.each([
    [up, "here"],
    [lost, "away"],
  ])("forgets that the server was back when it is lost again: %j", (then, kind) => {
    say(lost);
    vi.advanceTimersByTime(GRACE_MS);
    say(up);
    say(lost);
    vi.advanceTimersByTime(500);
    say(then);
    vi.advanceTimersByTime(BACK_MS + GRACE_MS);
    expect(state().kind).toBe(kind);
  });
});
