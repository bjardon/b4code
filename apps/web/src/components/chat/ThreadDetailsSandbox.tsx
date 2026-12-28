import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { PlusIcon, PowerIcon, PowerOffIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useSandboxStatus } from "../settings/useSandboxStatus";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

/** Tiny power dot overlaid on a sandbox's environment icon in the workspace row. */
export function SandboxStatusDot({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const status = useSandboxStatus(environmentId);
  if (status === null) return null;
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute -right-0.5 -bottom-0.5 size-1.75 rounded-full ring-2 ring-popover",
        status.dotClassName,
      )}
    />
  );
}

/** Power state, sleep countdown, and wake/stop/extend controls for a boat.dev sandbox. */
export function ThreadDetailsSandbox({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const status = useSandboxStatus(environmentId);
  const [confirmingStop, setConfirmingStop] = useState(false);

  if (status === null) return null;

  const {
    power,
    label,
    serverAnswering,
    error,
    stopError,
    wakesAfterStop,
    working,
    idleMinutes,
    stopsAt,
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
    stoppedAtClock,
    canWake,
    canStop,
    canExtend,
    extending,
    atMaxSleep,
    extendMinutes,
    wake,
    stop,
    extend,
  } = status;

  const showStopConfirm = confirmingStop && canStop && working > 0;

  const handleStopClick = () => {
    if (working > 0) {
      setConfirmingStop((open) => !open);
      return;
    }
    void stop();
  };

  const handleConfirmStop = () => {
    setConfirmingStop(false);
    void stop();
  };

  const tooltipTitle =
    power === "running" && serverAnswering
      ? working > 0
        ? gt`${{ label }} · Kept awake`
        : sleepingSoon
          ? gt`${{ label }} · Sleeping soon`
          : gt`${{ label }} · Running`
      : gt`${{ label }} · ${{ status: statusText }}`;

  const tooltipBody = (
    <div className="flex flex-col gap-0.5">
      <span className="text-foreground">{tooltipTitle}</span>
      {stopError !== null ? (
        <span className="text-muted-foreground">
          {power === "stopping"
            ? gt`Boat is retrying the stop: ${{ reason: stopError }}`
            : gt`The last stop failed: ${{ reason: stopError }}`}
        </span>
      ) : null}
      {power === "running" && serverAnswering ? (
        working > 0 ? (
          <>
            <span className="text-muted-foreground">
              {gt`${plural(
                { count: working },
                {
                  one: part`${{ count: working }} thread running. Sleep timer resets while work runs.`,
                  other: part`${{ count: working }} threads running. Sleep timer resets while work runs.`,
                },
              )}`}
            </span>
            {idleMinutes !== null ? (
              <span className="text-muted-foreground">
                {gt`Stops ${{ minutes: idleMinutes }} min after the last turn finishes`}
              </span>
            ) : null}
          </>
        ) : countdownLong !== null && stopClockTime !== null ? (
          <>
            <span className="text-muted-foreground">
              {gt`Sleeps in ${{ duration: countdownLong }} (at ${{ time: stopClockTime }}) if idle`}
            </span>
            {idleMinutes !== null ? (
              <span className="text-muted-foreground">
                {gt`Idle window: ${{ minutes: idleMinutes }} min`}
              </span>
            ) : null}
          </>
        ) : null
      ) : wakesAfterStop ? (
        <span className="text-muted-foreground">
          {gt`Still stopping, which can take a few minutes. It wakes as soon as that's done.`}
        </span>
      ) : power === "waking" ||
        power === "starting" ||
        (power === "running" && !serverAnswering) ? (
        <span className="text-muted-foreground">
          {gt`Booting sandbox and starting the server. Usually ready in about a minute.`}
        </span>
      ) : power === "stopping" ? (
        <span className="text-muted-foreground">
          {gt`Saving state and stopping the sandbox. Wake starts it again once that's done.`}
        </span>
      ) : power === "failed" ? (
        <span className="text-muted-foreground">
          {error ?? gt`The sandbox failed on its last action. Click Wake to retry.`}
        </span>
      ) : (
        <>
          <span className="text-muted-foreground">
            {gt`Switched off to save runtime. Click Wake or send a message to resume it.`}
          </span>
          {lastActiveClock !== null ? (
            <span className="text-muted-foreground">
              {gt`Last active: ${{ time: lastActiveClock }}`}
            </span>
          ) : null}
          {stoppedAtClock !== null ? (
            <span className="text-muted-foreground">
              {gt`Turned off: ${{ time: stoppedAtClock }}`}
            </span>
          ) : null}
        </>
      )}
      <span className="text-muted-foreground">{gt`Open environment`}</span>
    </div>
  );

  return (
    <ThreadDetailsSection
      headingId="thread-details-sandbox-heading"
      title={gt({ context: "thread details section title: boat.dev sandbox" })`Sandbox`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="flex flex-col text-xs">
        <div className="flex h-6 items-center gap-1 rounded-lg ps-2.5 pe-1.5 hover:bg-black/[0.035] dark:hover:bg-white/[0.08]">
          <Tooltip>
            <TooltipTrigger
              render={
                <Link
                  to="/environments/$environmentId"
                  params={{ environmentId }}
                  aria-label={gt`Sandbox: ${{ status: statusText }}`}
                  className="group flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              <span className="truncate text-muted-foreground group-hover:text-foreground">
                {gt({ context: "sandbox details row label" })`Sandbox`}
              </span>
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 font-medium whitespace-nowrap",
                  statusTone === "error"
                    ? "text-error-foreground"
                    : statusTone === "warning"
                      ? "text-warning-foreground"
                      : statusTone === "muted"
                        ? "text-muted-foreground"
                        : "text-foreground/80",
                )}
              >
                <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClassName)} />
                {statusText}
              </span>
            </TooltipTrigger>
            <TooltipPopup side="left" sideOffset={16}>
              {tooltipBody}
            </TooltipPopup>
          </Tooltip>
          {canStop ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-micro"
                    variant="ghost-destructive"
                    aria-label={gt`Stop ${{ label }}`}
                    aria-expanded={working > 0 ? showStopConfirm : undefined}
                    onClick={handleStopClick}
                  />
                }
              >
                <PowerOffIcon />
              </TooltipTrigger>
              <TooltipPopup side="left" sideOffset={12}>
                {working > 0
                  ? gt`Stop ${{ label }}. Work running there ends.`
                  : gt`Stop ${{ label }}`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {canWake ? (
            <Button type="button" size="micro" variant="outline" onClick={wake}>
              <PowerIcon />
              {gt`Wake`}
            </Button>
          ) : null}
        </div>

        {stopsAt !== null && sleepFill !== null && countdownShort !== null ? (
          <div className="flex h-6 items-center gap-1 rounded-lg ps-2.5 pe-1.5 hover:bg-black/[0.035] dark:hover:bg-white/[0.08]">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Link
                    to="/environments/$environmentId"
                    params={{ environmentId }}
                    aria-label={
                      working > 0
                        ? gt`Sleeps: kept awake while work runs`
                        : gt`Sleeps in ${{ duration: countdownShort }}`
                    }
                    className={cn(
                      "group grid min-w-0 flex-1 grid-cols-[auto_minmax(2rem,1fr)_auto] items-center gap-x-2.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      !canExtend && "pe-1",
                    )}
                  />
                }
              >
                <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
                  {gt({ context: "sandbox sleep countdown row label" })`Sleeps`}
                </span>
                <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
                  {sleepFill > 0 ? (
                    <span
                      className={cn(
                        "absolute inset-y-0 left-0 rounded-full",
                        sleepTone === "error"
                          ? "bg-error"
                          : sleepTone === "warning"
                            ? "bg-warning"
                            : sleepTone === "success"
                              ? "bg-success"
                              : "bg-muted-foreground",
                      )}
                      style={{ width: `max(${sleepFill}%, 6px)` }}
                    />
                  ) : null}
                </span>
                <span
                  className={cn(
                    "text-end font-medium whitespace-nowrap tabular-nums",
                    sleepTone === "error"
                      ? "text-error-foreground"
                      : sleepTone === "warning"
                        ? "text-warning-foreground"
                        : sleepTone === "success"
                          ? "text-success-foreground"
                          : "text-foreground/80",
                  )}
                >
                  {working > 0 ? (
                    <>
                      <span className="group-hover:hidden">{gt`Kept awake`}</span>
                      <span className="hidden group-hover:inline">
                        {idleMinutes !== null
                          ? gt`${{ minutes: idleMinutes }} min idle`
                          : gt`Active`}
                      </span>
                    </>
                  ) : stopClockTime !== null ? (
                    <>
                      <span className="group-hover:hidden">{countdownShort}</span>
                      <span className="hidden group-hover:inline">{stopClockTime}</span>
                    </>
                  ) : (
                    countdownShort
                  )}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="left" sideOffset={16}>
                {tooltipBody}
              </TooltipPopup>
            </Tooltip>
            {canExtend ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-micro"
                      variant="ghost-muted"
                      disabled={extending || atMaxSleep}
                      aria-label={
                        atMaxSleep
                          ? gt`Sleep time is at the 2-hour limit`
                          : gt`Extend sleep by ${{ minutes: extendMinutes }} min`
                      }
                      onClick={() => void extend()}
                    />
                  }
                >
                  <PlusIcon />
                </TooltipTrigger>
                <TooltipPopup side="left" sideOffset={12}>
                  {atMaxSleep
                    ? gt`Already at the 2-hour limit`
                    : gt`Extend sleep by ${{ minutes: extendMinutes }} min`}
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </div>
        ) : null}

        {showStopConfirm ? (
          <div className="mx-1 mt-1 rounded-lg border border-border/70 bg-background/80 p-2 text-xs">
            <p className="text-foreground/90">
              {gt`${plural(
                { count: working },
                {
                  one: part`${{ count: working }} thread is working on ${{ label }}. Stopping ends it.`,
                  other: part`${{ count: working }} threads are working on ${{ label }}. Stopping ends them.`,
                },
              )}`}
            </p>
            <div className="mt-2 flex gap-1.5">
              <Button size="xs" variant="destructive" onClick={handleConfirmStop}>
                {gt`Stop anyway`}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setConfirmingStop(false)}>
                {gt`Cancel`}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
