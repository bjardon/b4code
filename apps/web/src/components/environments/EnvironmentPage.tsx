import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  ArchiveIcon,
  BotIcon,
  CalendarClockIcon,
  ChevronLeftIcon,
  FlaskConicalIcon,
  FolderTreeIcon,
  GitBranchIcon,
  GlobeIcon,
  KeyboardIcon,
  KeyRoundIcon,
  MessagesSquareIcon,
  MicIcon,
  PanelsTopLeftIcon,
  PlugIcon,
  PlusIcon,
  PowerIcon,
  PowerOffIcon,
  ServerIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  WrenchIcon,
} from "lucide-react";
import { type ComponentType, type ReactNode, useState } from "react";

import { isElectron } from "~/env";
import { useSetEnvironmentPinned } from "~/hooks/useEnvironmentPin";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { boatIdleStop } from "~/state/boatIdleStop";
import { useQuietThreadShells } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";
import { type EnvironmentPresentation, useEnvironments } from "~/state/environments";
import { QueuedActions } from "./QueuedActions";
import { UnsavedMachines } from "./UnsavedMachines";
import { useFleetNode } from "~/state/fleetHubs";
import { SandboxStopsIn, useSandboxPower } from "../settings/BoatSandboxPower";
import { useSandboxStatus } from "../settings/useSandboxStatus";
import { JoinedStatus } from "./JoinedStatus";
import { ArchivedThreadsPanel } from "../settings/ArchivedThreadsPanel";
import { ConnectionsSettings } from "../settings/ConnectionsSettings";
import { DiagnosticsSettingsPanel } from "../settings/DiagnosticsSettings";
import { EnvironmentRow } from "../settings/EnvironmentRow";
import { BrowserSettingsPanel, DevicesSettingsPanel } from "../settings/IntegrationsSettings";
import { KeybindingsSettingsPanel } from "../settings/KeybindingsSettings";
import { LabsSettingsPanel } from "../settings/LabsSettingsPanel";
import { ProjectsSettings } from "../settings/ProjectsSettings";
import { ProviderSettingsPanel } from "../settings/ProviderSettingsPanel";
import { SavedBackendListRow } from "../settings/SavedEnvironmentRows";
import { ScheduledTasksSettings } from "../settings/ScheduledTasksSettings";
import { SecretsSettingsPanel } from "../settings/SecretsSettings";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import type { SettingsScopeSearch } from "../settings/settingsScope";
import { SETTINGS_NAV_LABELS } from "../settings/settingsSearch";
import { MaintenanceSettingsPanel, ThreadsSettingsPanel } from "../settings/SettingsPanels";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { SourceControlSettingsPanel } from "../settings/SourceControlSettings";
import { ToolsSettingsPanel } from "../settings/ToolsSettingsPanel";
import { VoiceSettingsPanel } from "../settings/VoiceSettingsPanel";
import { WorktreesSettingsPanel } from "../settings/WorktreesSettings";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  ENVIRONMENT_TAB_SETTINGS_PATH,
  environmentTabGroups,
  type EnvironmentSettingsTab,
  type EnvironmentTab,
} from "./environmentTabs";
import { EnvironmentMachineLoadSection } from "./EnvironmentMachineLoadSection";
import { useSavedEnvironmentActions } from "./useSavedEnvironmentActions";

const ENVIRONMENT_TAB_ICONS: Readonly<
  Record<EnvironmentTab, ComponentType<{ className?: string }>>
> = {
  overview: ServerIcon,
  providers: BotIcon,
  tools: PlugIcon,
  threads: MessagesSquareIcon,
  browser: GlobeIcon,
  devices: SmartphoneIcon,
  "scheduled-tasks": CalendarClockIcon,
  projects: PanelsTopLeftIcon,
  "source-control": GitBranchIcon,
  worktrees: FolderTreeIcon,
  access: ShieldCheckIcon,
  secrets: KeyRoundIcon,
  keybindings: KeyboardIcon,
  voice: MicIcon,
  maintenance: WrenchIcon,
  diagnostics: ActivityIcon,
  labs: FlaskConicalIcon,
  archived: ArchiveIcon,
};

/** One environment in the main pane: its status, and Settings' panels fixed to it. */
type ProjectScope = Pick<SettingsScopeSearch, "project" | "checkout">;

export function EnvironmentPage({
  environmentId,
  tab,
  scope,
  onScopeChange,
}: {
  environmentId: EnvironmentId;
  tab: EnvironmentTab;
  scope: ProjectScope;
  onScopeChange: (next: ProjectScope) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environments } = useEnvironments();
  const threads = useQuietThreadShells();
  const sandbox = useSandboxPower(environmentId);
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const working = threads.filter(
    (thread) => thread.environmentId === environmentId && isThreadWorking(thread),
  ).length;
  const showSecrets =
    environment?.serverConfig?.secretProviderSettings === true || tab === "secrets";
  const tabGroups = environmentTabGroups(showSecrets);
  const visibleTabs = tabGroups.flatMap((group) => group.tabs);
  const tabLabel = (candidate: EnvironmentTab) =>
    candidate === "overview"
      ? gt`Overview`
      : messages(SETTINGS_NAV_LABELS[ENVIRONMENT_TAB_SETTINGS_PATH[candidate]]);
  const running =
    working === 0
      ? gt`Nothing running`
      : gt`${plural(
          { count: working },
          {
            one: part`${{ count: working }} thread running`,
            other: part`${{ count: working }} threads running`,
          },
        )}`;
  const stopsAt =
    sandbox?.canStop && sandbox.sandbox.status.stopsAt !== null ? (
      <SandboxStopsIn stopsAt={sandbox.sandbox.status.stopsAt} />
    ) : null;
  const status = <JoinedStatus parts={{ power: sandbox?.text ?? null, stops: stopsAt, running }} />;

  return (
    <SidebarInset
      {...workspaceAreaProps("environment", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron}>
          <WorkspaceBreadcrumb ariaLabel={gt`Environment`} className="flex-1">
            <WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbText className="text-muted-foreground">
                {gt`Environments`}
              </WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">{environment?.label ?? gt`Unknown environment`}</h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          {environment === undefined ? null : (
            <span className="truncate text-muted-foreground text-xs max-sm:hidden">{status}</span>
          )}
        </WorkspacePageHeader>
        {environment === undefined ? (
          <SettingsPageContainer>
            <p className="text-muted-foreground text-sm">
              {gt`This environment isn't saved on this device anymore.`}
            </p>
          </SettingsPageContainer>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
            <nav
              aria-label={gt`Environment sections`}
              className="scrollbar-none flex shrink-0 gap-1 overflow-x-auto border-b px-3 lg:hidden"
            >
              {visibleTabs.map((candidate) => (
                <Link
                  key={candidate}
                  to="/environments/$environmentId"
                  params={{ environmentId }}
                  search={candidate === "overview" ? {} : { tab: candidate }}
                  aria-current={candidate === tab ? "page" : undefined}
                  className={cn(
                    "-mb-px shrink-0 border-b-2 px-2.5 pt-2 pb-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    candidate === tab
                      ? "border-foreground font-medium text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tabLabel(candidate)}
                </Link>
              ))}
            </nav>
            <nav
              aria-label={gt`Environment sections`}
              className="hidden w-52 shrink-0 flex-col gap-4 overflow-y-auto border-e px-2 py-3 lg:flex"
            >
              {tabGroups.map((group) => (
                <div key={group.id} className="flex flex-col gap-1">
                  <h2
                    id={`environment-nav-group-${group.id}`}
                    className={cn(
                      "px-2 text-xs font-medium text-muted-foreground/80",
                      group.headingHidden && "sr-only",
                    )}
                  >
                    {messages(group.heading)}
                  </h2>
                  <div
                    role="group"
                    aria-labelledby={`environment-nav-group-${group.id}`}
                    className="flex flex-col gap-0.5"
                  >
                    {group.tabs.map((candidate) => {
                      const Icon = ENVIRONMENT_TAB_ICONS[candidate];
                      const active = candidate === tab;
                      return (
                        <Link
                          key={candidate}
                          to="/environments/$environmentId"
                          params={{ environmentId }}
                          search={candidate === "overview" ? {} : { tab: candidate }}
                          aria-current={active ? "page" : undefined}
                          className={cn(
                            "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                            active
                              ? "bg-accent font-medium text-foreground"
                              : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                          )}
                        >
                          <Icon className="size-4 shrink-0" />
                          <span className="truncate">{tabLabel(candidate)}</span>
                        </Link>
                      );
                    })}
                  </div>
                </div>
              ))}
            </nav>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {tab === "overview" ? (
                <EnvironmentOverview environment={environment} />
              ) : (
                <EnvironmentSettingsTab
                  key={tab}
                  environment={environment}
                  tab={tab}
                  scope={scope}
                  onScopeChange={onScopeChange}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </SidebarInset>
  );
}

function EnvironmentOverview({ environment }: { environment: EnvironmentPresentation }) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const actions = useSavedEnvironmentActions();
  const setPinned = useSetEnvironmentPinned();
  const sandbox = useSandboxPower(environment.environmentId);
  const fleetNode = useFleetNode(environment.environmentId);
  const primary = environment.entry.target._tag === "PrimaryConnectionTarget";
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt`Connection`}>
        {primary ? (
          <EnvironmentRow
            environmentId={environment.environmentId}
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            label={environment.label}
            subtitle={connectionStatusText(environment.connection, messages)}
          />
        ) : (
          <SavedBackendListRow
            environment={environment}
            removingEnvironmentId={actions.removingId}
            onSetEnabled={(id, enabled) => void actions.setEnabled(id, enabled)}
            onSetPinned={setPinned}
            onRemove={(target) => void actions.remove(target)}
            // Adding a route reuses the pairing dialog, which lives in Settings.
            onAddRoute={() => void navigate({ to: "/settings/connections" })}
          />
        )}
      </SettingsSection>
      {sandbox !== null ? (
        <SettingsSection title={gt`Sandbox`}>
          <SandboxStatusRows environmentId={environment.environmentId} />
          <IdleStopRow
            environmentId={environment.environmentId}
            connected={environment.connection.phase === "connected"}
          />
        </SettingsSection>
      ) : null}
      {fleetNode !== null && fleetNode.queue.length > 0 ? (
        <SettingsSection title={gt`Waiting to send`}>
          <div className="px-3 py-3 sm:px-4">
            <QueuedActions fleetNode={fleetNode} />
          </div>
        </SettingsSection>
      ) : null}
      <UnsavedMachines hub={environment.environmentId} />
      <EnvironmentMachineLoadSection environmentId={environment.environmentId} />
      {actions.dialog}
    </SettingsPageContainer>
  );
}

/** Settings' own panel, with its machine fixed to this environment and the scope line hidden. */
function EnvironmentSettingsTab({
  environment,
  tab,
  scope,
  onScopeChange,
}: {
  environment: EnvironmentPresentation;
  tab: EnvironmentSettingsTab;
  scope: ProjectScope;
  onScopeChange: (next: ProjectScope) => void;
}) {
  const gt = useGT();
  const sandbox = useSandboxPower(environment.environmentId);
  const search: SettingsScopeSearch = { ...scope, machine: environment.environmentId };

  // Scheduled tasks reads cached tasks through the control plane even while a sandbox sleeps.
  if (environment.connection.phase !== "connected" && tab !== "scheduled-tasks") {
    return (
      <SettingsPageContainer>
        <div className="flex flex-col items-start gap-3">
          <p className="text-muted-foreground text-sm">
            {sandbox?.canWake
              ? sandbox.power === "stopping"
                ? gt`${{ label: environment.label }} is stopping. Its settings live on the sandbox, so wake it to see and change them.`
                : gt`${{ label: environment.label }} is off. Its settings live on the sandbox, so wake it to see and change them.`
              : sandbox?.power === "waking"
                ? gt`${{ label: environment.label }} is waking. Its settings show here once it's up.`
                : gt`Reconnect ${{ label: environment.label }} to change its settings.`}
          </p>
          {sandbox?.canWake ? (
            <Button size="sm" variant="outline" onClick={sandbox.wake}>
              {gt`Wake ${{ label: environment.label }}`}
            </Button>
          ) : null}
        </div>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsScopeProvider
      search={search}
      onChange={(next) => onScopeChange({ project: next.project, checkout: next.checkout })}
      singleEnvironment={tab === "providers" || tab === "secrets" || tab === "tools"}
      hideScopeSentence
    >
      {tab === "providers" ? (
        <EnvironmentProvidersTab
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : tab === "tools" ? (
        <ToolsSettingsPanel />
      ) : tab === "threads" ? (
        <ThreadsSettingsPanel />
      ) : tab === "browser" ? (
        <BrowserSettingsPanel />
      ) : tab === "devices" ? (
        <DevicesSettingsPanel />
      ) : tab === "scheduled-tasks" ? (
        <ScheduledTasksSettings />
      ) : tab === "projects" ? (
        <>
          {scope.project === undefined ? null : (
            <div className="shrink-0 border-b px-4 py-2">
              <Button size="xs" variant="ghost" onClick={() => onScopeChange({})}>
                <ChevronLeftIcon />
                {gt`All projects`}
              </Button>
            </div>
          )}
          <ProjectsSettings />
        </>
      ) : tab === "source-control" ? (
        <SourceControlSettingsPanel />
      ) : tab === "worktrees" ? (
        <WorktreesSettingsPanel />
      ) : tab === "access" ? (
        <ConnectionsSettings view="access" />
      ) : tab === "secrets" ? (
        <SecretsSettingsPanel />
      ) : tab === "keybindings" ? (
        <KeybindingsSettingsPanel />
      ) : tab === "voice" ? (
        <VoiceSettingsPanel />
      ) : tab === "maintenance" ? (
        <MaintenanceSettingsPanel />
      ) : tab === "diagnostics" ? (
        <DiagnosticsSettingsPanel />
      ) : tab === "labs" ? (
        <LabsSettingsPanel />
      ) : (
        <ArchivedThreadsPanel />
      )}
    </SettingsScopeProvider>
  );
}

function EnvironmentProvidersTab({ environmentId }: { environmentId: EnvironmentId }) {
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | undefined>(undefined);
  return (
    <ProviderSettingsPanel
      environmentId={environmentId}
      instanceId={instanceId}
      onOpenInstance={(next) => setInstanceId(next ?? undefined)}
      projectIds={[]}
    />
  );
}

const IDLE_STOP_CHOICES = [10, 20, 30, 45, 60, 90, 120, 240, 480, 1440];

/** Sandbox power status, Wake/Stop control, and sleep countdown bar for the Overview tab. */
function SandboxStatusRows({ environmentId }: { environmentId: EnvironmentId }) {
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
    dotClassName,
    statusText,
    statusTone,
    stopClockTime,
    sleepFill,
    sleepTone,
    countdownShort,
    lastActiveClock,
    lastActiveRelative,
    stoppedAtClock,
    stoppedAtRelative,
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

  const statusDescription =
    stopError !== null
      ? power === "stopping"
        ? gt`Boat is retrying the stop: ${{ reason: stopError }}`
        : gt`The last stop failed: ${{ reason: stopError }}`
      : wakesAfterStop
        ? gt`Still stopping, which can take a few minutes. It wakes as soon as that's done.`
        : power === "running" && serverAnswering
          ? working === 0
            ? gt`Nothing running.`
            : gt`${plural(
                { count: working },
                {
                  one: part`${{ count: working }} thread running.`,
                  other: part`${{ count: working }} threads running.`,
                },
              )}`
          : power === "waking" || power === "starting" || (power === "running" && !serverAnswering)
            ? gt`Booting sandbox and starting the server. Usually ready in about a minute.`
            : power === "stopping"
              ? gt`Saving state and stopping the sandbox. Wake starts it again once that's done.`
              : power === "failed"
                ? (error ?? gt`The sandbox failed on its last action.`)
                : gt`Switched off to save runtime. Wake it or send a message to resume.`;

  const sleepDescription =
    working > 0
      ? idleMinutes !== null
        ? gt`Kept awake while work runs. Stops ${{ minutes: idleMinutes }} min after the last turn finishes.`
        : gt`Kept awake while work runs.`
      : stopClockTime !== null
        ? gt`At ${{ time: stopClockTime }} if idle.`
        : gt`Stops automatically once idle.`;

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

  return (
    <>
      <div className="px-3 py-3 sm:px-4">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h3 className="truncate font-medium text-foreground text-sm">
              {gt({ context: "sandbox overview row title" })`Status`}
            </h3>
            <p
              className={cn(
                "text-muted-foreground text-xs",
                stopError === null ? "truncate" : "wrap-anywhere",
              )}
            >
              {statusDescription}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap",
                statusTone === "error"
                  ? "text-error-foreground"
                  : statusTone === "warning"
                    ? "text-warning-foreground"
                    : statusTone === "muted"
                      ? "text-muted-foreground"
                      : "text-foreground/85",
              )}
            >
              <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dotClassName)} />
              {statusText}
            </span>
            {canStop ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-expanded={working > 0 ? showStopConfirm : undefined}
                onClick={handleStopClick}
              >
                <PowerOffIcon />
                {gt({ context: "verb, stop a running sandbox" })`Stop`}
              </Button>
            ) : null}
            {canWake ? (
              <Button type="button" size="sm" variant="outline" onClick={wake}>
                <PowerIcon />
                {gt({ context: "verb, wake a stopped sandbox" })`Wake`}
              </Button>
            ) : null}
          </div>
        </div>
        {showStopConfirm ? (
          <div className="mt-3 rounded-lg border border-border/70 bg-background/80 p-2.5 text-xs">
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

      {stopsAt !== null && sleepFill !== null && countdownShort !== null ? (
        <PageRow
          title={gt({ context: "sandbox sleep countdown row label" })`Sleeps`}
          description={sleepDescription}
          action={
            <div className="flex shrink-0 items-center gap-3">
              <span className="relative h-[3px] w-24 rounded-full bg-muted-foreground/30 sm:w-32 dark:bg-muted-foreground/20">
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
                  "text-end text-xs font-medium whitespace-nowrap tabular-nums",
                  sleepTone === "error"
                    ? "text-error-foreground"
                    : sleepTone === "warning"
                      ? "text-warning-foreground"
                      : sleepTone === "success"
                        ? "text-success-foreground"
                        : "text-foreground/85",
                )}
              >
                {working > 0 ? gt`Kept awake` : countdownShort}
              </span>
              {canExtend ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={extending || atMaxSleep}
                        onClick={() => void extend()}
                      />
                    }
                  >
                    {extending ? null : <PlusIcon />}
                    {extending ? gt`Extending…` : gt`${{ minutes: extendMinutes }} min`}
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    {atMaxSleep
                      ? gt`Already at the 24-hour limit`
                      : gt`Push sleep time back by ${{ minutes: extendMinutes }} min`}
                  </TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
          }
        />
      ) : null}

      {working > 0 || lastActiveClock !== null ? (
        <PageRow
          title={gt({ context: "sandbox overview row title" })`Last active`}
          description={working > 0 ? gt`Active now.` : lastActiveClock}
          action={
            <span
              className={cn(
                "shrink-0 text-xs font-medium whitespace-nowrap tabular-nums",
                working > 0 ? "text-success-foreground" : "text-muted-foreground",
              )}
            >
              {working > 0
                ? gt({ context: "sandbox activity state" })`Now`
                : (lastActiveRelative ?? lastActiveClock)}
            </span>
          }
        />
      ) : null}

      {power !== "running" && stoppedAtClock !== null ? (
        <PageRow
          title={gt({ context: "sandbox overview row title" })`Turned off`}
          description={stoppedAtClock}
          action={
            <span className="shrink-0 text-xs font-medium text-muted-foreground whitespace-nowrap tabular-nums">
              {stoppedAtRelative ?? stoppedAtClock}
            </span>
          }
        />
      ) : null}
    </>
  );
}

/** The sandbox's own server keeps this window, so it is read and changed there while it runs. */
function IdleStopRow({
  environmentId,
  connected,
}: {
  environmentId: EnvironmentId;
  connected: boolean;
}) {
  const gt = useGT();
  const result = useAtomValue(boatIdleStop.idleStop({ environmentId, input: {} }));
  const canEdit = useAtomValue(boatIdleStop.setIdleStop.permissionAtom(environmentId));
  const save = useAtomCommand(boatIdleStop.setIdleStop);
  const [saving, setSaving] = useState(false);
  const minutes = connected ? AsyncResult.getOrElse(result, () => null) : null;
  const choices =
    minutes === null || IDLE_STOP_CHOICES.includes(minutes)
      ? IDLE_STOP_CHOICES
      : [...IDLE_STOP_CHOICES, minutes].toSorted((left, right) => left - right);
  const label = (value: number) =>
    value > 120 && value % 60 === 0
      ? gt`${{ hours: value / 60 }} h`
      : gt`${{ minutes: value }} min`;

  const choose = async (next: number) => {
    setSaving(true);
    await save({ environmentId, input: { minutes: next } });
    setSaving(false);
  };

  return (
    <PageRow
      title={gt`Stop after idle`}
      description={
        connected
          ? gt`Stops itself after this long with no running turn.`
          : gt`Wake the sandbox to change how long it waits.`
      }
      action={
        <Select
          value={minutes === null ? null : String(minutes)}
          disabled={minutes === null || !canEdit || saving}
          onValueChange={(next) => {
            if (typeof next !== "string") return;
            const parsed = Number(next);
            if (choices.includes(parsed) && parsed !== minutes) void choose(parsed);
          }}
        >
          <SelectTrigger size="sm" className="w-24 shrink-0" aria-label={gt`Stop after idle`}>
            <SelectValue>{minutes === null ? "–" : label(minutes)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {choices.map((value) => (
              <SelectItem hideIndicator key={value} value={String(value)}>
                {label(value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function PageRow({
  title,
  description,
  action,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3 px-3 py-3 sm:px-4">
      <div className="min-w-0 flex-1 space-y-1">
        <h3 className="truncate font-medium text-foreground text-sm">{title}</h3>
        {description ? (
          <p className="truncate text-muted-foreground text-xs">{description}</p>
        ) : null}
      </div>
      {action}
    </div>
  );
}
