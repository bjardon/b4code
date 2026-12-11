import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { SquarePenIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { useSetEnvironmentPinned } from "~/hooks/useEnvironmentPin";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { EnvironmentRow } from "../settings/EnvironmentRow";
import { SavedBackendListRow } from "../settings/SavedEnvironmentRows";
import { SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useSavedEnvironmentActions } from "./useSavedEnvironmentActions";

/** One environment in the main pane: its connection, what runs there, and its projects. */
export function EnvironmentPage({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const threads = useQuietThreadShells();
  const actions = useSavedEnvironmentActions();
  const setPinned = useSetEnvironmentPinned();
  const environment = environments.find((entry) => entry.environmentId === environmentId);

  const here = projects
    .filter((project) => project.environmentId === environmentId)
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const projectTitles = new Map(here.map((project) => [project.id, project.title]));
  const working = threads.filter(
    (thread) => thread.environmentId === environmentId && isThreadWorking(thread),
  );
  const primary = environment?.entry.target._tag === "PrimaryConnectionTarget";

  return (
    <SidebarInset
      {...workspaceAreaProps("environment", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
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
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer className="gap-8">
            {environment === undefined ? (
              <p className="text-muted-foreground text-sm">
                {gt`This environment isn't saved on this device anymore.`}
              </p>
            ) : (
              <>
                <SettingsSection title={gt`Connection`}>
                  {primary ? (
                    <EnvironmentRow
                      environmentId={environmentId}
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
                <SettingsSection title={gt`Working now`}>
                  {working.length === 0 ? (
                    <PageRow title={gt`No threads are working here.`} />
                  ) : (
                    working.map((thread) => (
                      <Link
                        key={thread.id}
                        to="/$environmentId/$threadId"
                        params={buildThreadRouteParams(
                          scopeThreadRef(thread.environmentId, thread.id),
                        )}
                        className="block rounded-xl outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      >
                        <PageRow
                          title={thread.title}
                          description={projectTitles.get(thread.projectId)}
                        />
                      </Link>
                    ))
                  )}
                </SettingsSection>
                <SettingsSection title={gt`Projects`}>
                  {here.length === 0 ? (
                    <PageRow title={gt`No projects on this environment yet.`} />
                  ) : (
                    here.map((project) => (
                      <PageRow
                        key={project.id}
                        title={
                          <span className="flex min-w-0 items-center gap-2">
                            <ProjectFavicon project={project} className="size-4 shrink-0" />
                            <span className="truncate">{project.title}</span>
                          </span>
                        }
                        description={project.workspaceRoot}
                        action={
                          <SharedTooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                aria-label={gt`New thread in ${{ project: project.title }}`}
                                onClick={() =>
                                  void handleNewThread(scopeProjectRef(environmentId, project.id))
                                }
                              />
                            }
                            label={gt`New thread`}
                          >
                            <SquarePenIcon />
                          </SharedTooltipTrigger>
                        }
                      />
                    ))
                  )}
                </SettingsSection>
              </>
            )}
          </WorkspacePageContainer>
        </div>
      </div>
      {actions.dialog}
    </SidebarInset>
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
