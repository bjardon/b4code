import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatSandboxPower } from "@t3tools/contracts/boatSandbox";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  EllipsisIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PowerIcon,
  PowerOffIcon,
  Settings2Icon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useOfflineBehindHub } from "../../state/fleetHubs";
import { useSetEnvironmentPinned } from "../../hooks/useEnvironmentPin";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import {
  poweredSandboxesAtom,
  stopSandbox,
  useSandboxStops,
  useSandboxWakes,
  wakeSandbox,
} from "../../state/boatSandboxes";
import {
  canWakeSandbox,
  type SandboxActions,
  shownSandboxPower,
} from "../../state/boatSandboxes.logic";
import { useQuietThreadShells } from "../../state/entities";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useSavedEnvironmentActions } from "../environments/useSavedEnvironmentActions";
import { JoinedStatus } from "../environments/JoinedStatus";
import { AddEnvironmentDialog } from "../settings/AddEnvironmentDialog";
import { SandboxStopsIn, useSandboxPower } from "../settings/BoatSandboxPower";
import { EnvironmentIconMenu } from "../settings/EnvironmentIconPicker";
import { RenameEnvironmentDialog } from "../settings/RenameEnvironmentDialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarContent, SidebarGroup, useSidebarMobile } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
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
  const actions = useSavedEnvironmentActions();
  const [addOpen, setAddOpen] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const openEnvironmentId = useLocation({
    select: (location) => {
      const match = /^\/environments\/([^/]+)$/.exec(location.pathname);
      return match ? decodeURIComponent(match[1]!) : null;
    },
  });

  const workingByEnvironment = new Map<EnvironmentId, number>();
  for (const thread of threads) {
    if (!isThreadWorking(thread)) continue;
    workingByEnvironment.set(
      thread.environmentId,
      (workingByEnvironment.get(thread.environmentId) ?? 0) + 1,
    );
  }
  const byLabel = (left: EnvironmentPresentation, right: EnvironmentPresentation) =>
    Number(right.pinned) - Number(left.pinned) || left.label.localeCompare(right.label);
  const sandboxRows = environments
    .filter((environment) => sandboxes.has(environment.environmentId))
    .toSorted(byLabel);
  const otherRows = environments
    .filter((environment) => !sandboxes.has(environment.environmentId))
    .toSorted(
      (left, right) => Number(isPrimary(right)) - Number(isPrimary(left)) || byLabel(left, right),
    );
  const groups = [
    { key: "sandboxes", label: gt`Sandboxes`, rows: sandboxRows },
    {
      key: "other",
      label: gt({ context: "environments that are not sandboxes" })`Other`,
      rows: otherRows,
    },
  ].filter((group) => group.rows.length > 0);

  const closeMobileSheet = () => {
    if (isMobile) setOpenMobile(false);
  };
  const manage = () => {
    closeMobileSheet();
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
                {gt`Environments`}
              </span>
              <SharedTooltipTrigger
                render={
                  <Button
                    aria-label={gt`Manage environments`}
                    onClick={manage}
                    size="icon-xs"
                    variant="ghost-muted"
                  />
                }
                label={gt`Manage environments`}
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
              {gt`No saved environments.`}
            </p>
          ) : null}
          {groups.map((group) => (
            <section key={group.key} aria-label={group.label}>
              {group.key === "sandboxes" ? (
                <SandboxesGroupHeader
                  label={group.label}
                  rows={group.rows}
                  workingByEnvironment={workingByEnvironment}
                />
              ) : groups.length > 1 ? (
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
                    selected={openEnvironmentId === environment.environmentId}
                    removing={actions.removingId === environment.environmentId}
                    onOpen={closeMobileSheet}
                    onRemove={() => void actions.remove(environment)}
                  />
                ))}
              </ul>
            </section>
          ))}
          <div className="px-1 pt-2">
            <AddEnvironmentDialog
              open={addOpen}
              routeTarget={null}
              error={addError}
              savedEnvironments={environments.filter((environment) => !isPrimary(environment))}
              onOpenChange={(open) => {
                setAddOpen(open);
                if (!open) setAddError(null);
              }}
              onErrorChange={setAddError}
            />
          </div>
        </SidebarGroup>
      </SidebarContent>
      {actions.dialog}
      <SidebarChromeFooter />
    </div>
  );
}

/** The Sandboxes heading, with Wake all and Stop all in an actions menu. */
function SandboxesGroupHeader({
  label,
  rows,
  workingByEnvironment,
}: {
  label: string;
  rows: ReadonlyArray<EnvironmentPresentation>;
  workingByEnvironment: ReadonlyMap<EnvironmentId, number>;
}) {
  const gt = useGT();
  const sandboxes = useAtomValue(poweredSandboxesAtom);
  const waking = useSandboxWakes((state) => state.waking);
  const stopping = useSandboxStops((state) => state.stopping);
  const [confirmingStop, setConfirmingStop] = useState(false);

  const rowsWhere = (
    matches: (power: BoatSandboxPower, actions: SandboxActions) => boolean,
  ): ReadonlyArray<EnvironmentPresentation> =>
    rows.filter(({ environmentId }) => {
      const power = sandboxes.get(environmentId)?.status.power;
      const actions = {
        waking: waking.has(environmentId),
        stopping: stopping.has(environmentId),
      };
      return power !== undefined && matches(power, actions);
    });
  const wakeable = rowsWhere(canWakeSandbox);
  const stoppable = rowsWhere((power, actions) => shownSandboxPower(power, actions) === "running");
  const working = stoppable.reduce(
    (total, row) => total + (workingByEnvironment.get(row.environmentId) ?? 0),
    0,
  );

  const wakeAll = () => {
    for (const row of wakeable) {
      void wakeSandbox(row.environmentId).catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`${{ label: row.label }} did not wake`,
          description: error instanceof Error ? error.message : String(error),
        });
      });
    }
  };
  const stopAll = () => {
    setConfirmingStop(false);
    for (const row of stoppable) {
      void stopSandbox(row.environmentId).then((failure) => {
        if (failure === null) return;
        toastManager.add({
          type: "error",
          title: gt`${{ label: row.label }} did not stop`,
          description: failure,
        });
      });
    }
  };

  return (
    <>
      <div className="group/sandboxes flex items-center gap-1 pt-2 pe-1.5 ps-2">
        <h3 className="min-w-0 flex-1 truncate py-1 font-medium text-muted-foreground text-xs">
          {label}
        </h3>
        <span className="flex opacity-0 group-focus-within/sandboxes:opacity-100 group-hover/sandboxes:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={gt`Sandbox actions`}
                />
              }
            >
              <EllipsisIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={wakeable.length === 0} onClick={wakeAll}>
                <PowerIcon />
                {gt`Wake all`}
              </MenuItem>
              <MenuItem
                variant="destructive"
                disabled={stoppable.length === 0}
                onClick={() => (working > 0 ? setConfirmingStop(true) : stopAll())}
              >
                <PowerOffIcon />
                {gt`Stop all`}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </span>
      </div>
      {confirmingStop ? (
        <div className="mx-2 mb-1.5 rounded-lg border border-sidebar-border bg-background p-2.5 text-xs">
          <p>
            {gt`${plural({ count: working }, { one: part`${{ count: working }} thread is working in these sandboxes. Stopping them ends it.`, other: part`${{ count: working }} threads are working in these sandboxes. Stopping them ends them.` })}`}
          </p>
          <div className="mt-2 flex gap-1.5">
            <Button size="xs" variant="destructive" onClick={stopAll}>
              {gt`Stop all anyway`}
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setConfirmingStop(false)}>
              {gt`Cancel`}
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}

function EnvironmentSidebarRow({
  environment,
  working,
  selected,
  removing,
  onOpen,
  onRemove,
}: {
  environment: EnvironmentPresentation;
  working: number;
  selected: boolean;
  removing: boolean;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sandbox = useSandboxPower(environment.environmentId);
  const offlineBehindHub = useOfflineBehindHub(environment.environmentId);
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const setPinned = useSetEnvironmentPinned();
  const { enabled } = environment.entry;
  const phase = environment.connection.phase;
  const primary = isPrimary(environment);

  const stop = async () => {
    if (sandbox === null) return;
    setConfirmingStop(false);
    await sandbox.stop();
  };

  const workingText = working > 0 ? gt`${{ count: working }} working` : null;
  let dotClassName: string;
  let statusParts: Record<string, ReactNode>;
  if (sandbox !== null) {
    const { status } = sandbox.sandbox;
    const { power } = status;
    dotClassName =
      sandbox.power === "failed"
        ? "bg-destructive"
        : power === "running" &&
            status.serverAnswering &&
            sandbox.power !== "waking" &&
            sandbox.stopError === null
          ? "bg-success"
          : power === "stopped"
            ? "bg-muted-foreground/40"
            : "bg-warning";
    statusParts = {
      power: sandbox.text,
      stops:
        sandbox.canStop && status.stopsAt !== null ? (
          <SandboxStopsIn stopsAt={status.stopsAt} />
        ) : null,
      working: workingText,
    };
  } else if (!enabled) {
    dotClassName = "bg-muted-foreground/40";
    statusParts = { power: gt`Switched off` };
  } else if (offlineBehindHub) {
    dotClassName = connectionPhaseDotClassName("offline");
    statusParts = { power: gt`Offline` };
  } else {
    dotClassName = connectionPhaseDotClassName(phase);
    statusParts = {
      power:
        primary && phase === "connected"
          ? gt`This machine`
          : connectionStatusText(environment.connection, messages),
      working: workingText,
    };
  }
  const canReconnect =
    sandbox === null &&
    enabled &&
    !primary &&
    (phase === "offline" || phase === "error" || phase === "available");

  return (
    <li className="flex flex-col">
      <div
        className={cn(
          "group/env flex min-h-11 items-center gap-1.5 rounded-lg pe-1.5 hover:bg-accent/60",
          selected && "bg-accent hover:bg-accent",
        )}
      >
        <Link
          to="/environments/$environmentId"
          params={{ environmentId: environment.environmentId }}
          aria-current={selected ? "page" : undefined}
          onClick={onOpen}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1.5 ps-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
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
              <JoinedStatus parts={statusParts} />
            </p>
          </div>
        </Link>
        {sandbox?.canWake ? (
          <Button size="xs" variant="outline" onClick={sandbox.wake}>
            <PowerIcon />
            {gt`Wake`}
          </Button>
        ) : null}
        {sandbox?.canStop ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Stop ${{ environment: environment.label }}`}
                aria-expanded={working > 0 ? confirmingStop : undefined}
                onClick={() => (working > 0 ? setConfirmingStop((open) => !open) : void stop())}
              />
            }
            label={gt`Stop`}
          >
            <PowerOffIcon />
          </SharedTooltipTrigger>
        ) : null}
        {canReconnect ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void retryNow(environment.environmentId)}
          >
            {gt`Reconnect`}
          </Button>
        ) : null}
        <span className="flex opacity-0 group-focus-within/env:opacity-100 group-hover/env:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  disabled={removing}
                  aria-label={gt`More actions for ${{ label: environment.label }}`}
                />
              }
            >
              <EllipsisIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => setPinned(environment.environmentId, !environment.pinned)}>
                {environment.pinned ? <PinOffIcon /> : <PinIcon />}
                {environment.pinned
                  ? gt({ context: "verb, unpin an environment" })`Unpin`
                  : gt({ context: "verb, pin an environment" })`Pin`}
              </MenuItem>
              <EnvironmentIconMenu
                environmentId={environment.environmentId}
                serverConfig={environment.serverConfig}
              />
              <MenuItem onClick={() => setRenameOpen(true)}>
                <PencilIcon />
                {gt`Rename…`}
              </MenuItem>
              {primary ? null : (
                <>
                  <MenuSeparator />
                  <MenuItem variant="destructive" onClick={onRemove}>
                    {removing ? gt`Removing…` : gt`Remove from this device…`}
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </Menu>
        </span>
        <RenameEnvironmentDialog
          open={renameOpen}
          onOpenChange={setRenameOpen}
          target={{
            environmentId: environment.environmentId,
            label: environment.label,
            serverConfig: phase === "connected" ? environment.serverConfig : null,
          }}
        />
      </div>
      {confirmingStop && sandbox !== null ? (
        <div className="mx-2 mb-1.5 rounded-lg border border-sidebar-border bg-background p-2.5 text-xs">
          <p>
            {gt`${plural({ count: working }, { one: part`${{ count: working }} thread is working on ${{ label: environment.label }}. Stopping ends it.`, other: part`${{ count: working }} threads are working on ${{ label: environment.label }}. Stopping ends them.` })}`}
          </p>
          <div className="mt-2 flex gap-1.5">
            <Button size="xs" variant="destructive" onClick={() => void stop()}>
              {gt`Stop anyway`}
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setConfirmingStop(false)}>
              {gt`Cancel`}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
