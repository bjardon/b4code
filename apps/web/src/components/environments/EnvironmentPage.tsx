import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronLeftIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "~/env";
import { useSetEnvironmentPinned } from "~/hooks/useEnvironmentPin";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { boatIdleStop } from "~/state/boatIdleStop";
import { useQuietThreadShells } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";
import { type EnvironmentPresentation, useEnvironments } from "~/state/environments";
import { SandboxStopsIn, useSandboxPower } from "../settings/BoatSandboxPower";
import { JoinedStatus } from "./JoinedStatus";
import { EnvironmentRow } from "../settings/EnvironmentRow";
import { ProjectsSettings } from "../settings/ProjectsSettings";
import { ProviderSettingsPanel } from "../settings/ProviderSettingsPanel";
import { SavedBackendListRow } from "../settings/SavedEnvironmentRows";
import { ScheduledTasksSettings } from "../settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import type { SettingsScopeSearch } from "../settings/settingsScope";
import { MaintenanceSettingsPanel, ThreadsSettingsPanel } from "../settings/SettingsPanels";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { SourceControlSettingsPanel } from "../settings/SourceControlSettings";
import { ToolsSettingsPanel } from "../settings/ToolsSettingsPanel";
import { WorktreesSettingsPanel } from "../settings/WorktreesSettings";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ENVIRONMENT_TABS, type EnvironmentTab } from "./environmentTabs";
import { useSavedEnvironmentActions } from "./useSavedEnvironmentActions";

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
  const { environments } = useEnvironments();
  const threads = useQuietThreadShells();
  const sandbox = useSandboxPower(environmentId);
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const working = threads.filter(
    (thread) => thread.environmentId === environmentId && isThreadWorking(thread),
  ).length;
  const tabLabels: Record<EnvironmentTab, string> = {
    overview: gt`Overview`,
    providers: gt`Providers`,
    projects: gt`Projects`,
    worktrees: gt`Worktrees`,
    "source-control": gt`Source control`,
    tools: gt`Tools`,
    threads: gt`Threads`,
    "scheduled-tasks": gt`Scheduled tasks`,
    maintenance: gt`Maintenance`,
  };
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
          <>
            <nav
              aria-label={gt`Environment sections`}
              className="scrollbar-none flex shrink-0 gap-1 overflow-x-auto border-b px-3"
            >
              {ENVIRONMENT_TABS.map((candidate) => (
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
                  {tabLabels[candidate]}
                </Link>
              ))}
            </nav>
            <div className="flex min-h-0 flex-1 flex-col">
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
          </>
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
          <IdleStopRow
            environmentId={environment.environmentId}
            connected={environment.connection.phase === "connected"}
          />
        </SettingsSection>
      ) : null}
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
  tab: Exclude<EnvironmentTab, "overview">;
  scope: ProjectScope;
  onScopeChange: (next: ProjectScope) => void;
}) {
  const gt = useGT();
  const sandbox = useSandboxPower(environment.environmentId);
  const search: SettingsScopeSearch = { ...scope, machine: environment.environmentId };

  if (environment.connection.phase !== "connected") {
    return (
      <SettingsPageContainer>
        <div className="flex flex-col items-start gap-3">
          <p className="text-muted-foreground text-sm">
            {sandbox?.canWake
              ? gt`${{ label: environment.label }} is off. Its settings live on the sandbox, so wake it to see and change them.`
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
      singleEnvironment={tab === "providers" || tab === "tools"}
      hideScopeSentence
    >
      {tab === "providers" ? (
        <ProviderSettingsPanel environmentId={environment.environmentId} projectIds={[]} scoped />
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
      ) : tab === "worktrees" ? (
        <WorktreesSettingsPanel />
      ) : tab === "source-control" ? (
        <SourceControlSettingsPanel />
      ) : tab === "tools" ? (
        <ToolsSettingsPanel />
      ) : tab === "threads" ? (
        <ThreadsSettingsPanel />
      ) : tab === "scheduled-tasks" ? (
        <ScheduledTasksSettings />
      ) : (
        <MaintenanceSettingsPanel />
      )}
    </SettingsScopeProvider>
  );
}

const IDLE_STOP_CHOICES = [10, 20, 30, 45, 60, 90, 120];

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
  const label = (value: number) => gt`${{ minutes: value }} min`;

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
