import { useAtomValue } from "@effect/atom-react";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { BoatSandboxPower, EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { boatIdleStop } from "../../state/boatIdleStop";
import { useQuietThreadShells } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { formatShortTimestamp } from "../../timestampFormat";
import { useSandboxPower } from "./BoatSandboxPower";

const DEFAULT_IDLE_STOP_MINUTES = 20;
const SLEEP_WARNING_MINUTES = 5;
const SLEEP_ERROR_MINUTES = 2;

const IDLE_STOP_ATOM = Atom.make(AsyncResult.initial<number | null, never>()).pipe(
  Atom.withLabel("boat-sandboxes:idle-stop:idle"),
);

type SandboxStateTone = "success" | "warning" | "error" | "muted" | null;

function sandboxStatusDotClassName(
  power: BoatSandboxPower | "waking",
  serverAnswering: boolean,
  sleepingSoon: boolean,
): string {
  if (power === "failed") return "bg-destructive";
  if (power === "running" && serverAnswering) {
    return sleepingSoon ? "bg-warning" : "bg-success";
  }
  if (power === "stopped") return "bg-muted-foreground/45";
  return "bg-warning";
}

function useSandboxWorkingCount(environmentId: EnvironmentId): number {
  const threads = useQuietThreadShells();
  let count = 0;
  for (const thread of threads) {
    if (thread.environmentId === environmentId && isThreadWorking(thread)) count += 1;
  }
  return count;
}

/**
 * Derived power state, sleep countdown, bar fill, and formatted clock time for a
 * boat.dev sandbox, or null for any non-sandbox environment.
 */
export function useSandboxStatus(environmentId: EnvironmentId) {
  const gt = useGT();
  const sandbox = useSandboxPower(environmentId);
  const working = useSandboxWorkingCount(environmentId);
  const nowMinute = useNowMinute();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  const idleStopResult = useAtomValue(
    sandbox !== null && connected
      ? boatIdleStop.idleStop({ environmentId, input: {} })
      : IDLE_STOP_ATOM,
  );

  if (sandbox === null) return null;

  const { status } = sandbox.sandbox;
  const { power, label, canWake, canStop, wake, stop } = sandbox;
  const idleMinutes = connected ? AsyncResult.getOrElse(idleStopResult, () => null) : null;
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const stopsAt = canStop ? status.stopsAt : null;
  const remainingMs =
    stopsAt !== null ? Math.max(0, DateTime.toEpochMillis(stopsAt) - nowMs) : null;
  const remainingMinutes = remainingMs !== null ? Math.floor(remainingMs / 60_000) : null;
  const sleepingSoon =
    working === 0 && remainingMinutes !== null && remainingMinutes <= SLEEP_WARNING_MINUTES;
  const dotClassName = sandboxStatusDotClassName(power, status.serverAnswering, sleepingSoon);

  const statusText =
    power === "waking" || power === "starting"
      ? gt`Waking…`
      : power === "running"
        ? status.serverAnswering
          ? gt({ context: "sandbox power status" })`Running`
          : gt`Starting…`
        : power === "stopping"
          ? gt`Stopping…`
          : power === "failed"
            ? gt({ context: "sandbox power status" })`Failed`
            : gt({ context: "sandbox power status" })`Off`;

  const statusTone: SandboxStateTone =
    power === "failed"
      ? "error"
      : power === "stopped"
        ? "muted"
        : power === "running" && status.serverAnswering
          ? null
          : "warning";

  const stopClockTime =
    stopsAt !== null ? formatShortTimestamp(DateTime.formatIso(stopsAt), timestampFormat) : null;
  const windowMinutes = idleMinutes ?? DEFAULT_IDLE_STOP_MINUTES;

  const sleepFill =
    remainingMs === null
      ? null
      : working > 0
        ? 100
        : Math.max(0, Math.min(100, Math.round((remainingMs / (windowMinutes * 60_000)) * 100)));

  const sleepTone: SandboxStateTone =
    remainingMinutes === null
      ? null
      : working > 0
        ? "success"
        : remainingMinutes <= SLEEP_ERROR_MINUTES
          ? "error"
          : remainingMinutes <= SLEEP_WARNING_MINUTES
            ? "warning"
            : null;

  const hours = remainingMinutes !== null ? Math.floor(remainingMinutes / 60) : 0;
  const mins = remainingMinutes !== null ? remainingMinutes % 60 : 0;
  const countdownShort =
    remainingMinutes === null
      ? null
      : remainingMinutes === 0
        ? gt`< 1 min`
        : hours === 0
          ? gt`${{ minutes: remainingMinutes }} min`
          : mins === 0
            ? gt`${{ hours }} h`
            : gt`${{ hours }} h ${{ minutes: mins }} m`;

  const countdownLong =
    remainingMinutes === null
      ? null
      : remainingMinutes === 0
        ? gt`under a minute`
        : hours === 0
          ? gt`${{ minutes: remainingMinutes }} min`
          : mins === 0
            ? gt`${{ hours }} h`
            : gt`${{ hours }} h ${{ minutes: mins }} min`;

  return {
    power,
    label,
    serverAnswering: status.serverAnswering,
    error: status.error,
    connected,
    working,
    idleMinutes,
    stopsAt,
    remainingMinutes,
    sleepingSoon,
    dotClassName,
    statusText,
    statusTone,
    stopClockTime,
    sleepFill,
    sleepTone,
    countdownShort,
    countdownLong,
    canWake,
    canStop,
    wake,
    stop,
  };
}
