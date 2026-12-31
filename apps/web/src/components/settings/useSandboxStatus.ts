import { useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOAT_MAX_AWAKE_MINUTES, type BoatSandboxPower } from "@t3tools/contracts/boatSandbox";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { boatIdleStop, extendSandboxSleep, useSandboxExtends } from "../../state/boatIdleStop";
import { useQuietThreadShells } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { formatDayAwareTimestamp, formatShortTimestamp } from "../../timestampFormat";
import { toastManager } from "../ui/toast";
import { useSandboxPower } from "./BoatSandboxPower";

const DEFAULT_IDLE_STOP_MINUTES = 20;
const SLEEP_WARNING_MINUTES = 5;
const SLEEP_ERROR_MINUTES = 2;
const EXTEND_SLEEP_MINUTES = 30;
const MAX_EXTENDABLE_REMAINING_MINUTES = BOAT_MAX_AWAKE_MINUTES - 5;

const IDLE_STOP_ATOM = Atom.make(AsyncResult.initial<number | null, never>()).pipe(
  Atom.withLabel("boat-sandboxes:idle-stop:idle"),
);

type SandboxStateTone = "success" | "warning" | "error" | "muted" | null;

function sandboxStatusDotClassName(
  power: BoatSandboxPower | "waking",
  serverAnswering: boolean,
  warn: boolean,
): string {
  if (power === "failed") return "bg-destructive";
  if (power === "running" && serverAnswering) {
    return warn ? "bg-warning" : "bg-success";
  }
  if (power === "stopped") return "bg-muted-foreground/45";
  return "bg-warning";
}

function useSandboxThreadActivity(environmentId: EnvironmentId) {
  const threads = useQuietThreadShells();
  let working = 0;
  let latestThreadMs: number | null = null;
  for (const thread of threads) {
    if (thread.environmentId !== environmentId) continue;
    if (isThreadWorking(thread)) working += 1;
    const updatedMs = Date.parse(thread.updatedAt);
    if (!Number.isNaN(updatedMs) && (latestThreadMs === null || updatedMs > latestThreadMs)) {
      latestThreadMs = updatedMs;
    }
  }
  return { working, latestThreadMs };
}

/**
 * Derived power state, sleep countdown, bar fill, activity/stop timestamps, and
 * wake/stop/extend actions for a boat.dev sandbox, or null for any non-sandbox environment.
 */
export function useSandboxStatus(environmentId: EnvironmentId) {
  const gt = useGT();
  const messages = useMessages();
  const sandbox = useSandboxPower(environmentId);
  const { working, latestThreadMs } = useSandboxThreadActivity(environmentId);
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
  const canExtendPermission = useAtomValue(boatIdleStop.extendSleep.permissionAtom(environmentId));
  const extending = useSandboxExtends((state) => state.extending.has(environmentId));

  if (sandbox === null) return null;

  const { status } = sandbox.sandbox;
  const { power, label, wakesAfterStop, stopError, canWake, canStop, wake, stop } = sandbox;
  const idleMinutes = connected ? AsyncResult.getOrElse(idleStopResult, () => null) : null;
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const stopsAt = power === "running" && status.serverAnswering ? status.stopsAt : null;
  const remainingMs =
    stopsAt !== null ? Math.max(0, DateTime.toEpochMillis(stopsAt) - nowMs) : null;
  const remainingMinutes = remainingMs !== null ? Math.floor(remainingMs / 60_000) : null;
  const sleepingSoon =
    working === 0 && remainingMinutes !== null && remainingMinutes <= SLEEP_WARNING_MINUTES;
  const dotClassName = sandboxStatusDotClassName(
    power,
    status.serverAnswering,
    sleepingSoon || stopError !== null,
  );

  const statusText = wakesAfterStop
    ? gt`Stopping, then waking…`
    : power === "waking" || power === "starting"
      ? gt`Waking…`
      : power === "running"
        ? stopError !== null
          ? gt`Stop failed`
          : status.serverAnswering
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
        : power === "running" && status.serverAnswering && stopError === null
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

  const stoppedAtIso =
    status.stoppedAt !== undefined && status.stoppedAt !== null
      ? DateTime.formatIso(status.stoppedAt)
      : null;
  const serverLastActiveMs =
    status.lastActiveAt !== undefined && status.lastActiveAt !== null
      ? DateTime.toEpochMillis(status.lastActiveAt)
      : null;
  const stoppedAtMs =
    status.stoppedAt !== undefined && status.stoppedAt !== null
      ? DateTime.toEpochMillis(status.stoppedAt)
      : null;
  const lastActiveMs =
    latestThreadMs !== null || serverLastActiveMs !== null
      ? Math.max(latestThreadMs ?? 0, serverLastActiveMs ?? 0)
      : stoppedAtMs;
  const lastActiveAtIso = lastActiveMs !== null ? new Date(lastActiveMs).toISOString() : null;

  const lastActiveClock =
    lastActiveAtIso !== null
      ? formatDayAwareTimestamp(lastActiveAtIso, timestampFormat, nowMs, undefined, messages)
      : null;
  const lastActiveRelative =
    lastActiveAtIso !== null ? formatRelativeTimeLabel(lastActiveAtIso, messages, nowMs) : null;
  const stoppedAtClock =
    stoppedAtIso !== null
      ? formatDayAwareTimestamp(stoppedAtIso, timestampFormat, nowMs, undefined, messages)
      : null;
  const stoppedAtRelative =
    stoppedAtIso !== null ? formatRelativeTimeLabel(stoppedAtIso, messages, nowMs) : null;

  const canExtend = working === 0 && connected && canExtendPermission && stopsAt !== null;
  const atMaxSleep =
    remainingMinutes !== null && remainingMinutes >= MAX_EXTENDABLE_REMAINING_MINUTES;

  const extend = async () => {
    const failure = await extendSandboxSleep(environmentId, EXTEND_SLEEP_MINUTES);
    if (failure !== null) {
      toastManager.add({
        type: "error",
        title: gt`Could not extend ${{ label }}`,
        description: failure,
      });
    }
  };

  return {
    power,
    label,
    serverAnswering: status.serverAnswering,
    error: status.error,
    stopError,
    wakesAfterStop,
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
    lastActiveClock,
    lastActiveRelative,
    stoppedAtClock,
    stoppedAtRelative,
    canWake,
    canStop,
    canExtend,
    extending,
    atMaxSleep,
    extendMinutes: EXTEND_SLEEP_MINUTES,
    wake,
    stop: () => stop(working),
    extend,
  };
}
