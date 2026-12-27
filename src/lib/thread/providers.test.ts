import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentProbe } from "#lib/tauri";
import { probe, sharedRead, TRUST_TIERS } from "#lib/thread/providers";

vi.mock("#lib/tauri", () => ({ agentProbe: vi.fn() }));
const asked = vi.mocked(agentProbe);

beforeEach(() => void asked.mockReset());

describe("probe", () => {
  it("says why a program cannot be used, and which one is there", async () => {
    asked.mockResolvedValueOnce({ available: true, version: "2.1.400" });
    expect(await probe("claude_code")).toEqual({ reason: null, version: "2.1.400" });
    asked.mockResolvedValueOnce({ available: false, detail: "Not Signed In\u202E" });
    expect((await probe("codex")).reason).toBe("Not Signed In\\u202E");
    asked.mockResolvedValueOnce({ available: false });
    expect((await probe("codex")).reason).toBe("Codex CLI Not Available");
    asked.mockRejectedValueOnce(new Error("closed"));
    expect((await probe("codex")).reason).toBe("Probe Failed: closed");
  });

  it("asks once while an answer is out, and again after it", async () => {
    asked.mockResolvedValue({ available: true });
    await Promise.all([probe("codex"), probe("codex")]);
    expect(asked).toHaveBeenCalledTimes(1);
    await probe("codex");
    expect(asked).toHaveBeenCalledTimes(2);
  });
});

describe("sharedRead", () => {
  it("reads again after a read that failed", async () => {
    const read = vi.fn<() => Promise<string>>();
    read.mockRejectedValueOnce(new Error("closed")).mockResolvedValueOnce("/dev/tern");
    await expect(sharedRead("root", read)).rejects.toThrow("closed");
    expect(await sharedRead("root", read)).toBe("/dev/tern");
  });
});

// What a person is promised about their own machine, word for word.
describe("TRUST_TIERS", () => {
  it("says of each program what each tier lets it do", () => {
    const said = (tiers: Readonly<Record<string, { readonly explanation: string }>>) =>
      Object.entries(tiers).map(([tier, { explanation }]) => [tier, explanation]);
    expect(said(TRUST_TIERS.claude_code)).toEqual([
      ["restricted", "Commands And File Writes Are Denied — Read-Only Exploration."],
      [
        "standard",
        "Reads Run; Commands With Side Effects And File Edits Ask You First. Common Spellings Of sudo And rm -rf Are Blocked Outright.",
      ],
      [
        "write_enabled",
        "File Edits And The Commands mkdir, touch, rm, rmdir, cp And sed Run In The Working Directory Without Asking, And So Do mv Before Claude Code 2.1.340 And PowerShell's Set-Content, Add-Content, Clear-Content And Remove-Item; Other Commands Ask You First. Common Spellings Of sudo And rm -rf Are Blocked Outright.",
      ],
    ]);
    expect(said(TRUST_TIERS.codex)).toEqual([
      [
        "restricted",
        "Every Gated Action Asks You First, And The Sandbox Is Read-Only. On Windows There Is No Sandbox: What You Allow Can Write Anywhere.",
      ],
      [
        "standard",
        "Every Gated Action Asks You First; File Writes Are Sandboxed To The Folder It Works In, And The Home Folder Is Read-Only. On Windows There Is No Sandbox: What You Allow Can Write Anywhere.",
      ],
      [
        "write_enabled",
        "The Model Asks Only When It Decides To; File Writes Are Sandboxed To The Folder It Works In. On Windows There Is No Sandbox: What You Allow Can Write Anywhere.",
      ],
    ]);
  });
});
