import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import { PowerIcon, PowerOffIcon, Settings2Icon } from "lucide-react";
import { useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { poweredSandboxesAtom } from "../../state/boatSandboxes";
import { useQuietThreadShells } from "../../state/entities";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useSandboxPower } from "../settings/BoatSandboxPower";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarContent, SidebarGroup, useSidebarMobile } from "../ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "./SidebarChrome";

const isPrimary = (environment: EnvironmentPresentation) =>
  environment.entry.target._tag === "PrimaryConnectionTarget";

/** The Environments sidebar tab: every saved environment, with power and reconnect on its row. */
export function EnvironmentsSidebar() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { environments } = useEnvironments();
  const sandboxes = useAtomValue(poweredSandboxesAtom);
  const threads = useQuietThreadShells();

  const workingByEnvironment = new Map<EnvironmentId, number>();
  for (const thread of threads) {
    if (!isThreadWorking(thread)) continue;
    workingByEnvironment.set(
      thread.environmentId,
      (workingByEnvironment.get(thread.environmentId) ?? 0) + 1,
    );
  }
  const byLabel = (left: EnvironmentPresentation, right: EnvironmentPresentation) =>
    left.label.localeCompare(right.label);
  const sandboxRows = environments
    .filter((environment) => sandboxes.has(environment.environmentId))
    .toSorted(byLabel);
  const otherRows = environments
    .filter((environment) => !sandboxes.has(environment.environmentId))
    .toSorted(
      (left, right) => Number(isPrimary(right)) - Number(isPrimary(left)) || byLabel(left, right),
    );
  const groups = [
    { key: "sandboxes", label: gt("Sandboxes"), rows: sandboxRows },
    {
      key: "other",
      label: gt("Other", { $context: "environments that are not sandboxes" }),
      rows: otherRows,
    },
  ].filter((group) => group.rows.length > 0);

  const manage = () => {
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/settings/connections" });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        className="min-h-full"
        fixedHeader={
          <SidebarGroup className="z-[1]">
            <div className="flex h-8 items-center gap-1 pl-2">
              <span className="min-w-0 flex-1 truncate font-medium text-sm">
                {gt("Environments")}
              </span>
              <SharedTooltipTrigger
                render={
                  <Button
                    aria-label={gt("Manage environments")}
                    onClick={manage}
                    size="icon-xs"
                    variant="ghost-muted"
                  />
                }
                label={gt("Manage environments")}
              >
                <Settings2Icon />
              </SharedTooltipTrigger>
            </div>
          </SidebarGroup>
        }
      >
        <SidebarGroup className="flex-1">
          {groups.length === 0 ? (
            <p className="px-2 py-1.5 text-muted-foreground text-xs">
              {gt("No saved environments.")}
            </p>
          ) : null}
          {groups.map((group) => (
            <section key={group.key} aria-label={group.label}>
              {groups.length > 1 ? (
                <h3 className="px-2 pt-3 pb-1 font-medium text-muted-foreground text-xs">
                  {group.label}
                </h3>
              ) : null}
              <ul className="flex flex-col">
                {group.rows.map((environment) => (
                  <EnvironmentSidebarRow
                    key={environment.environmentId}
                    environment={environment}
                    working={workingByEnvironment.get(environment.environmentId) ?? 0}
                  />
                ))}
              </ul>
            </section>
          ))}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter />
    </div>
  );
}

function formatClockTime(dateTime: DateTime.Utc) {
  return new Date(DateTime.toEpochMillis(dateTime)).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

function EnvironmentSidebarRow({
  environment,
  working,
}: {
  environment: EnvironmentPresentation;
  working: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sandbox = useSandboxPower(environment.environmentId);
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [stopPending, setStopPending] = useState(false);
  const { enabled } = environment.entry;
  const phase = environment.connection.phase;

  const stop = async () => {
    if (sandbox === null) return;
    setConfirmingStop(false);
    setStopPending(true);
    await sandbox.stop();
    setStopPending(false);
  };

  const workingText = working > 0 ? gt("{count} working", { count: working }) : null;
  let dotClassName: string;
  let statusParts: Array<string | null>;
  if (sandbox !== null) {
    const { status } = sandbox.sandbox;
    const { power } = status;
    dotClassName =
      sandbox.power === "failed"
        ? "bg-destructive"
        : power === "running" && status.serverAnswering && sandbox.power !== "waking"
          ? "bg-success"
          : power === "stopped"
            ? "bg-muted-foreground/40"
            : "bg-warning";
    statusParts = [
      stopPending ? gt("Stopping…") : sandbox.text,
      sandbox.canStop && status.stopsAt !== null
        ? gt("stops at {time}", { time: formatClockTime(status.stopsAt) })
        : null,
      workingText,
    ];
  } else if (!enabled) {
    dotClassName = "bg-muted-foreground/40";
    statusParts = [gt("Switched off")];
  } else {
    dotClassName = connectionPhaseDotClassName(phase);
    statusParts = [
      isPrimary(environment) && phase === "connected"
        ? gt("This machine")
        : connectionStatusText(environment.connection, messages),
      workingText,
    ];
  }
  const canReconnect =
    sandbox === null &&
    enabled &&
    !isPrimary(environment) &&
    (phase === "offline" || phase === "error" || phase === "available");

  return (
    <li className="flex flex-col">
      <div className="flex min-h-11 items-center gap-2.5 rounded-lg px-2 py-1.5">
        <span className="relative flex size-7 shrink-0 items-center justify-center rounded-md bg-accent">
          <EnvironmentMachineIcon
            aria-hidden
            environmentId={environment.environmentId}
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            className="size-4 text-muted-foreground"
          />
          <span
            aria-hidden
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-sidebar",
              dotClassName,
            )}
          />
        </span>
        <div className={cn("min-w-0 flex-1", !enabled && "opacity-60")}>
          <p className="truncate text-sm">{environment.label}</p>
          <p className="truncate text-muted-foreground text-xs">
            {statusParts.filter((part) => part !== null).join(" · ")}
          </p>
        </div>
        {sandbox?.canWake ? (
          <Button size="xs" variant="outline" onClick={sandbox.wake}>
            <PowerIcon />
            {gt("Wake")}
          </Button>
        ) : null}
        {sandbox?.canStop && !stopPending ? (
          <Button
            size="xs"
            variant="outline"
            aria-expanded={working > 0 ? confirmingStop : undefined}
            onClick={() => (working > 0 ? setConfirmingStop((open) => !open) : void stop())}
          >
            <PowerOffIcon />
            {gt("Stop")}
          </Button>
        ) : null}
        {canReconnect ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void retryNow(environment.environmentId)}
          >
            {gt("Reconnect")}
          </Button>
        ) : null}
      </div>
      {confirmingStop && sandbox !== null ? (
        <div className="mx-2 mb-1.5 rounded-lg border border-sidebar-border bg-background p-2.5 text-xs">
          <p>
            {gt(
              "{count, plural, one {{count} thread is working on {label}. Stopping ends it.} other {{count} threads are working on {label}. Stopping ends them.}}",
              { count: working, label: environment.label },
            )}
          </p>
          <div className="mt-2 flex gap-1.5">
            <Button size="xs" variant="destructive" onClick={() => void stop()}>
              {gt("Stop anyway")}
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setConfirmingStop(false)}>
              {gt("Cancel")}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
