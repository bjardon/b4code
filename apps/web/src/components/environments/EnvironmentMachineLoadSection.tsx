import {
  type HostStorageSummary,
  percentOf,
  summarizeHostStorage,
} from "@t3tools/client-runtime/host-storage";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HostPressureLevel,
  type HostResourcesSnapshot,
  worstHostPressureLevel,
} from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, useGT } from "gt-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "../settings/settingsLayout";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

type LoadTone = "error" | "warning" | null;

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("environment-overview:machine-load:idle"));

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

const toneOf = (level: HostPressureLevel | undefined): LoadTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function MachineLoadRow({
  title,
  description,
  fill,
  tone,
  value,
  tooltip,
}: {
  readonly title: string;
  readonly description: string;
  readonly fill: number | null;
  readonly tone: LoadTone;
  readonly value: string;
  readonly tooltip?: ReactNode;
}) {
  const row = (
    <div className="@container px-3 py-3 sm:px-4">
      <div className="flex flex-col gap-2 @min-[32rem]:flex-row @min-[32rem]:items-center @min-[32rem]:gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="truncate font-medium text-foreground text-sm">{title}</h3>
          <p
            className={cn(
              "text-xs",
              tone === "error"
                ? "text-error-foreground"
                : tone === "warning"
                  ? "text-warning-foreground"
                  : "text-muted-foreground",
            )}
          >
            {description}
          </p>
        </div>
        <div className="flex items-center justify-between gap-3 @min-[32rem]:w-64">
          {fill !== null ? (
            <span
              role="meter"
              aria-label={title}
              aria-valuenow={fill}
              aria-valuetext={value}
              className="relative h-1 flex-1 rounded-full bg-muted-foreground/20"
            >
              {fill > 0 ? (
                <span
                  className={cn(
                    "absolute inset-y-0 left-0 rounded-full",
                    tone === "error"
                      ? "bg-error"
                      : tone === "warning"
                        ? "bg-warning"
                        : "bg-muted-foreground",
                  )}
                  style={{ width: `max(${fill}%, 6px)` }}
                />
              ) : null}
            </span>
          ) : null}
          <span
            className={cn(
              "min-w-28 text-end text-xs font-medium whitespace-nowrap tabular-nums",
              tone === "error"
                ? "text-error-foreground"
                : tone === "warning"
                  ? "text-warning-foreground"
                  : fill === null
                    ? "text-muted-foreground"
                    : "text-foreground/85",
            )}
          >
            {value}
          </span>
        </div>
      </div>
    </div>
  );

  if (tooltip === undefined) return row;

  return (
    <Tooltip>
      <TooltipTrigger render={row} />
      <TooltipPopup side="top" align="end">
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}

function DiskBreakdownTooltip({ storage }: { readonly storage: HostStorageSummary }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 tabular-nums">
      {storage.disks.map((disk) => (
        <div key={disk.mount} className="col-span-3 grid grid-cols-subgrid items-baseline">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-foreground">{disk.displayName}</span>
            {disk.isT3Storage ? (
              <span className="shrink-0 text-3xs text-muted-foreground">T3</span>
            ) : null}
          </span>
          <span className="whitespace-nowrap text-end text-foreground/80">
            {`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}
          </span>
          <span className="whitespace-nowrap text-end text-muted-foreground">
            {`${disk.usedPercent}%`}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Live CPU, memory, and disk meters for the Environment Overview page; hidden while disconnected. */
export function EnvironmentMachineLoadSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  const result = useAtomValue(
    connected && documentVisible
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );

  // Hold back stale samples from before a disconnect until a fresh reading arrives.
  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  if (!connected || sample === null || sample === staleSample) return null;

  const snapshot = sample;
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const storage = summarizeHostStorage(snapshot);
  const cpuTone =
    pressure === undefined
      ? null
      : toneOf(worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }));
  const memoryTone = toneOf(pressure?.memory);
  const diskTone = toneOf(pressure?.disk);

  const cpuDescription =
    cpuTone === null
      ? gt`${plural(
          { count: snapshot.cpuCount },
          {
            one: part`${{ count: snapshot.cpuCount }} CPU`,
            other: part`${{ count: snapshot.cpuCount }} CPUs`,
          },
        )}`
      : gt`Work waits for a free CPU or for the disk, so agents run slowly.`;

  const memoryDescription =
    memoryTone === null
      ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`
      : gt`Agents keep waiting while the system frees up memory.`;

  const diskWarningFreeBytes =
    storage === null
      ? null
      : storage.primarySource === "t3"
        ? pressure?.diskFreeBytes != null
          ? Math.min(storage.primary.freeBytes, pressure.diskFreeBytes)
          : storage.primary.freeBytes
        : (pressure?.diskFreeBytes ?? null);
  const diskWarningFree = diskWarningFreeBytes === null ? null : formatBytes(diskWarningFreeBytes);

  const diskDescription =
    storage === null
      ? ""
      : diskTone === "error"
        ? diskWarningFree !== null
          ? gt`Almost out of disk space · ${{ free: diskWarningFree }} free`
          : gt`Almost out of disk space`
        : diskTone === "warning"
          ? diskWarningFree !== null
            ? gt`Running low on disk space · ${{ free: diskWarningFree }} free`
            : gt`Running low on disk space`
          : gt`${{ free: formatBytes(storage.primary.freeBytes) }} free (${{ percent: storage.primary.usedPercent }}% used)`;

  const showDiskBreakdown = storage !== null && storage.disks.length > 1;

  return (
    <SettingsSection title={gt`Machine load`}>
      <MachineLoadRow
        title={gt({ context: "machine load row label" })`CPU`}
        description={cpuDescription}
        fill={snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization)}
        tone={cpuTone}
        value={
          snapshot.cpuUtilization === null
            ? gt`Unavailable`
            : `${percentOf(snapshot.cpuUtilization)}%`
        }
      />
      <MachineLoadRow
        title={gt({ context: "machine load row label" })`Memory`}
        description={memoryDescription}
        fill={
          snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null
        }
        tone={memoryTone}
        value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
      />
      {storage !== null ? (
        <MachineLoadRow
          title={gt({ context: "machine load row label" })`Disk`}
          description={diskDescription}
          fill={storage.primary.usedPercent}
          tone={diskTone}
          value={`${formatBytes(storage.primary.usedBytes)} / ${formatBytes(storage.primary.totalBytes)}`}
          tooltip={showDiskBreakdown ? <DiskBreakdownTooltip storage={storage} /> : undefined}
        />
      ) : null}
    </SettingsSection>
  );
}
