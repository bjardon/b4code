import { SandboxSleep, ExtendSleepButton } from "../settings/SandboxSleep";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { PowerIcon, PowerOffIcon } from "lucide-react";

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
    countdownShort,
    countdownLong,
    lastActiveClock,
    stoppedAtClock,
    canWake,
    canStop,
    wake,
    stop,
  } = status;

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
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt`Stop ${{ label }}`}
                    onClick={() => void stop()}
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
            <Button
              type="button"
              size="xs"
              aria-label={gt`Wake ${{ label }}`}
              variant="outline"
              onClick={wake}
            >
              <PowerIcon />
              {gt`Wake`}
            </Button>
          ) : null}
        </div>

        {stopsAt !== null && countdownShort !== null ? (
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
                    className="group flex min-w-0 flex-1 items-center gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <span className="me-auto truncate text-muted-foreground group-hover:text-foreground">
                  {gt({ context: "sandbox sleep countdown row label" })`Sleeps`}
                </span>
                <SandboxSleep status={status} />
              </TooltipTrigger>
              <TooltipPopup side="left" sideOffset={16}>
                {tooltipBody}
              </TooltipPopup>
            </Tooltip>
            <ExtendSleepButton status={status} compact />
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
