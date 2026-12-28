import type { BoatSandboxPower } from "@t3tools/contracts/boatSandbox";

/** What this client has under way for a sandbox, ahead of what its controller last reported. */
export interface SandboxActions {
  readonly waking: boolean;
  readonly stopping: boolean;
}

export const shownSandboxPower = (
  power: BoatSandboxPower,
  { waking, stopping }: SandboxActions,
): BoatSandboxPower | "waking" => (waking ? "waking" : stopping ? "stopping" : power);

/**
 * A sandbox that is stopping can be woken: its controller waits for the stop, then starts it.
 * Not while this client is still asking for that stop, or Wake would appear under a double click
 * on Stop.
 */
export const canWakeSandbox = (
  power: BoatSandboxPower,
  { waking, stopping }: SandboxActions,
): boolean =>
  !waking && !stopping && (power === "stopped" || power === "failed" || power === "stopping");

/** Whether not to dial a sandbox directly. One that is stopping still answers, but loses writes. */
export function holdsSandboxConnection(
  power: BoatSandboxPower,
  wake: "none" | "requested" | "answered",
): boolean {
  if (power === "stopping") return wake !== "answered";
  return power === "stopped" && wake === "none";
}
