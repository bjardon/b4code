import { useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { useSandboxStatus } from "./useSandboxStatus";

type SandboxStatus = NonNullable<ReturnType<typeof useSandboxStatus>>;

export function SandboxSleep({ status }: { status: SandboxStatus }) {
  const gt = useGT();
  const { working, sleepFill, sleepTone, countdownShort } = status;
  if (working > 0)
    return <span className="font-medium text-success-foreground">{gt`Kept awake`}</span>;
  if (sleepFill === null || countdownShort === null) return null;
  return (
    <>
      <span aria-hidden className="relative h-1 min-w-4 flex-1 rounded-full bg-muted-foreground/20">
        <span
          className={cn(
            "absolute inset-y-0 start-0 rounded-full",
            sleepTone === "error"
              ? "bg-error"
              : sleepTone === "warning"
                ? "bg-warning"
                : "bg-muted-foreground",
          )}
          style={{ width: sleepFill + "%" }}
        />
      </span>
      <span
        className={cn(
          "font-medium tabular-nums",
          sleepTone === "error"
            ? "text-error-foreground"
            : sleepTone === "warning"
              ? "text-warning-foreground"
              : "text-foreground/85",
        )}
      >
        {countdownShort}
      </span>
    </>
  );
}

export function ExtendSleepButton({
  status,
  compact = false,
}: {
  status: SandboxStatus;
  compact?: boolean;
}) {
  const gt = useGT();
  const { canExtend, extend, extending, extendMinutes, atMaxSleep } = status;
  if (!canExtend) return null;
  const label = atMaxSleep
    ? gt`Already at the 24-hour limit`
    : gt`Extend sleep by ${{ minutes: extendMinutes }} min`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size={compact ? "icon-xs" : "sm"}
            variant={compact ? "ghost-muted" : "outline"}
            disabled={extending || atMaxSleep}
            aria-label={label}
            onClick={() => void extend()}
          />
        }
      >
        <PlusIcon aria-hidden />
        {compact ? null : extending ? gt`Extending…` : gt`${{ minutes: extendMinutes }} min`}
      </TooltipTrigger>
      <TooltipPopup side={compact ? "left" : "top"}>{label}</TooltipPopup>
    </Tooltip>
  );
}
