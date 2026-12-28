import { describe, expect, it } from "vite-plus/test";

import { canWakeSandbox, holdsSandboxConnection, shownSandboxPower } from "./boatSandboxes.logic";

const idle = { waking: false, stopping: false };

describe("waking a sandbox that is stopping", () => {
  it("is offered once the stop is under way at boat, and only once", () => {
    expect(canWakeSandbox("stopping", idle)).toBe(true);
    expect(canWakeSandbox("stopping", { waking: true, stopping: false })).toBe(false);
    expect(canWakeSandbox("running", { waking: false, stopping: true })).toBe(false);
    expect(canWakeSandbox("running", idle)).toBe(false);
    expect(shownSandboxPower("stopping", { waking: true, stopping: false })).toBe("waking");
  });

  it("keeps this client off the sandbox until its server is back", () => {
    expect(holdsSandboxConnection("stopping", "none")).toBe(true);
    expect(holdsSandboxConnection("stopping", "requested")).toBe(true);
    expect(holdsSandboxConnection("stopping", "answered")).toBe(false);
    expect(holdsSandboxConnection("stopped", "requested")).toBe(false);
    expect(holdsSandboxConnection("running", "none")).toBe(false);
  });
});
