import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatSandboxPower as Power } from "@t3tools/contracts/boatSandbox";
import * as DateTime from "effect/DateTime";
import { PowerIcon, PowerOffIcon } from "lucide-react";
import { useGT } from "gt-react";

import {
  stopSandbox,
  usePoweredSandbox,
  useSandboxStops,
  useSandboxWakes,
  wakeSandbox,
} from "../../state/boatSandboxes";
import { useNowMinute } from "../../hooks/useNowMinute";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function formatClockTime(dateTime: DateTime.Utc) {
  return new Date(DateTime.toEpochMillis(dateTime)).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "stops in 12 min", turning into the clock time while hovered. */
export function SandboxStopsIn({ stopsAt }: { stopsAt: DateTime.Utc }) {
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}Z`);
  const left = Math.max(0, Math.floor((DateTime.toEpochMillis(stopsAt) - now) / 60_000));
  const hours = Math.floor(left / 60);
  const minutes = left % 60;
  const countdown =
    left === 0
      ? gt`stops in under a minute`
      : hours === 0
        ? gt`stops in ${{ minutes }} min`
        : minutes === 0
          ? gt`stops in ${{ hours }} h`
          : gt`stops in ${{ hours }} h ${{ minutes }} min`;
  return (
    <span className="group/stops">
      <span className="group-hover/stops:hidden">{countdown}</span>
      <span className="hidden group-hover/stops:inline">
        {gt`stops at ${{ time: formatClockTime(stopsAt) }}`}
      </span>
    </span>
  );
}

/** Power state, label, and actions for a powered sandbox, or null for any other environment. */
export function useSandboxPower(environmentId: EnvironmentId) {
  const gt = useGT();
  const sandbox = usePoweredSandbox(environmentId);
  const waking = useSandboxWakes((state) => state.waking.has(environmentId));
  const stopping = useSandboxStops((state) => state.stopping.has(environmentId));
  if (sandbox === null) return null;
  const power: Power | "waking" = waking ? "waking" : stopping ? "stopping" : sandbox.status.power;
  const label = sandbox.status.label;

  const wake = () => {
    void wakeSandbox(environmentId).catch((error: unknown) => {
      toastManager.add({
        type: "error",
        title: gt`${{ label }} did not wake`,
        description: error instanceof Error ? error.message : String(error),
      });
    });
  };
  const stop = async () => {
    const failure = await stopSandbox(environmentId);
    if (failure !== null) {
      toastManager.add({
        type: "error",
        title: gt`${{ label }} did not stop`,
        description: failure,
      });
    }
  };

  const text =
    power === "waking" || power === "starting"
      ? gt`Waking…`
      : power === "running"
        ? sandbox.status.serverAnswering
          ? gt`Sandbox on`
          : gt`Sandbox starting…`
        : power === "stopping"
          ? gt`Stopping…`
          : power === "failed"
            ? gt`Sandbox failed`
            : gt`Sandbox off`;
  return {
    sandbox,
    power,
    label,
    text,
    canWake: power === "stopped" || power === "failed",
    canStop: power === "running",
    wake,
    stop,
  };
}

/**
 * Power for an environment that runs in a boat.dev sandbox, shown on its row
 * when a connected server powers it. Renders nothing for any other environment.
 */
export function BoatSandboxPowerControl({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const power = useSandboxPower(environmentId);
  if (power === null) return null;
  const { label, text, canWake, canStop, wake, stop } = power;

  return (
    <span className="flex shrink-0 items-center gap-1">
      <span className="text-muted-foreground text-xs">{text}</span>
      {canWake ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Wake ${{ label }}`}
                onClick={wake}
              />
            }
          >
            <PowerIcon />
          </TooltipTrigger>
          <TooltipPopup side="top">{gt`Wake ${{ label }}`}</TooltipPopup>
        </Tooltip>
      ) : null}
      {canStop ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost-destructive"
                size="icon-xs"
                aria-label={gt`Stop ${{ label }}`}
                onClick={() => void stop()}
              />
            }
          >
            <PowerOffIcon />
          </TooltipTrigger>
          <TooltipPopup side="top">{gt`Stop ${{ label }}. Work running there ends.`}</TooltipPopup>
        </Tooltip>
      ) : null}
    </span>
  );
}
