import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { ChartNoAxesColumnIcon, MessagesSquareIcon, ServerIcon, SettingsIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { poweredSandboxesAtom } from "../../state/boatSandboxes";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { sidebarTabShortcutLabel, useSidebarTab } from "./sidebarTab";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarUpdatePill } from "./SidebarUpdatePill";

function SidebarTabItem({
  icon,
  label,
  shortcut,
  active = false,
  badge = 0,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  shortcut?: string;
  active?: boolean;
  badge?: number;
  onClick: () => void;
}) {
  return (
    <SidebarMenuItem className="relative flex min-w-0 max-w-8 flex-1">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            aria-pressed={active}
            isActive={active}
            onClick={onClick}
            size="icon"
          >
            {icon}
          </SidebarMenuButton>
        }
        label={shortcut ? `${label} (${shortcut})` : label}
      />
      {badge > 0 ? (
        <span
          aria-hidden
          className="pointer-events-none absolute top-0.5 right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-success px-1 font-semibold text-3xs text-white tabular-nums"
        >
          {badge}
        </span>
      ) : null}
    </SidebarMenuItem>
  );
}

/** Sidebar tabs (Threads, Environments) and links to full pages, in the sidebar footer. */
export const SidebarTabBar = memo(function SidebarTabBar() {
  const gt = useGT();
  const navigate = useNavigate();
  const [tab, setTab] = useSidebarTab();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const sandboxes = useAtomValue(poweredSandboxesAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  let runningSandboxes = 0;
  // A controller can report sandboxes this device never saved; the list wouldn't show them.
  for (const [environmentId, sandbox] of sandboxes) {
    if (sandbox.status.power === "running" && presentations.has(environmentId))
      runningSandboxes += 1;
  }

  // Tabs only swap the sidebar list; the links below open a page, so they close the mobile sheet.
  const openPage = (open: () => unknown) => {
    if (isMobile) setOpenMobile(false);
    void open();
  };

  return (
    <SidebarMenu className="flex-row items-center">
      <SidebarTabItem
        icon={<MessagesSquareIcon />}
        label={gt`Threads`}
        shortcut={sidebarTabShortcutLabel("threads")}
        active={tab === "threads"}
        onClick={() => setTab("threads")}
      />
      <SidebarTabItem
        icon={<ServerIcon />}
        label={
          runningSandboxes > 0
            ? gt`${plural({ count: runningSandboxes }, { one: part`Environments, ${{ count: runningSandboxes }} sandbox running`, other: part`Environments, ${{ count: runningSandboxes }} sandboxes running` })}`
            : gt`Environments`
        }
        shortcut={sidebarTabShortcutLabel("environments")}
        active={tab === "environments"}
        badge={runningSandboxes}
        onClick={() => setTab("environments")}
      />
      <li aria-hidden className="mx-1 h-4 w-px shrink-0 bg-sidebar-border" />
      {pullRequestsSupported && !hiddenEntries.includes("pullRequests") ? (
        <SidebarTabItem
          icon={<PullRequestGlyph.pullRequest />}
          label={gt`Pull requests`}
          onClick={() =>
            openPage(() =>
              navigate({ to: "/pull-requests", search: readPullRequestListPreferences() }),
            )
          }
        />
      ) : null}
      {issuesSupported && !hiddenEntries.includes("issues") ? (
        <SidebarTabItem
          icon={<IssueGlyph.issue />}
          label={gt({ context: "sidebar link to the list of issues" })`Issues`}
          onClick={() =>
            openPage(() => navigate({ to: "/issues", search: readIssueListPreferences() }))
          }
        />
      ) : null}
      {!hiddenEntries.includes("usage") ? (
        <SidebarTabItem
          icon={<ChartNoAxesColumnIcon />}
          label={gt`Usage`}
          onClick={() => openPage(() => navigate({ to: "/usage" }))}
        />
      ) : null}
      <SidebarTabItem
        icon={<SettingsIcon />}
        label={gt`Settings`}
        onClick={() => openPage(() => navigate({ to: "/settings" }))}
      />
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});
