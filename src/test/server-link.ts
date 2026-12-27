import { act } from "@testing-library/react";
import { onTestFinished } from "vitest";
import { useLink } from "#store/link";

/** The server is away for the rest of the case, and was heard last at `heardAt`. */
export function loseServer(heardAt: number, refused = false): void {
  onTestFinished(() => useLink.setState(useLink.getInitialState()));
  act(() => useLink.setState({ link: { kind: "away", heardAt, refused } }));
}

export function serverIsBack(): void {
  act(() => useLink.setState({ link: { kind: "back" } }));
}
