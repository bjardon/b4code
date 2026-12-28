import { msg, type Msg } from "gt-react";

import type { SettingsPath } from "../settings/settingsSearch";

export const ENVIRONMENT_TABS = [
  "overview",
  "providers",
  "tools",
  "threads",
  "browser",
  "devices",
  "scheduled-tasks",
  "projects",
  "source-control",
  "worktrees",
  "access",
  "secrets",
  "keybindings",
  "voice",
  "maintenance",
  "diagnostics",
  "labs",
  "archived",
] as const;
export type EnvironmentTab = (typeof ENVIRONMENT_TABS)[number];
export type EnvironmentSettingsTab = Exclude<EnvironmentTab, "overview">;

/** Maps every environment-scoped settings tab to its canonical Settings modal path. */
export const ENVIRONMENT_TAB_SETTINGS_PATH: Readonly<Record<EnvironmentSettingsTab, SettingsPath>> =
  {
    providers: "/settings/providers",
    tools: "/settings/tools",
    threads: "/settings/threads",
    browser: "/settings/browser",
    devices: "/settings/devices",
    "scheduled-tasks": "/settings/scheduled-tasks",
    projects: "/settings/projects",
    "source-control": "/settings/source-control",
    worktrees: "/settings/worktrees",
    access: "/settings/access",
    secrets: "/settings/secrets",
    keybindings: "/settings/keybindings",
    voice: "/settings/voice",
    maintenance: "/settings/maintenance",
    diagnostics: "/settings/diagnostics",
    labs: "/settings/labs",
    archived: "/settings/archived",
  };

export interface EnvironmentTabGroup {
  readonly id: string;
  readonly heading: string | Msg;
  readonly headingHidden?: true;
  readonly tabs: ReadonlyArray<EnvironmentTab>;
}

const ALL_ENVIRONMENT_TAB_GROUPS: ReadonlyArray<EnvironmentTabGroup> = [
  {
    id: "overview",
    heading: msg("Overview"),
    headingHidden: true,
    tabs: ["overview"],
  },
  {
    id: "agents",
    heading: msg("Agents"),
    tabs: ["providers", "tools", "threads", "browser", "devices", "scheduled-tasks"],
  },
  {
    id: "code",
    heading: msg("Code"),
    tabs: ["projects", "source-control", "worktrees"],
  },
  {
    id: "connections",
    heading: msg("Connections"),
    tabs: ["access", "secrets"],
  },
  {
    id: "preferences",
    heading: msg("Preferences"),
    tabs: ["keybindings", "voice"],
  },
  {
    id: "more",
    heading: msg("More"),
    headingHidden: true,
    tabs: ["maintenance", "diagnostics", "labs", "archived"],
  },
];

const ENVIRONMENT_TAB_GROUPS_WITHOUT_SECRETS = ALL_ENVIRONMENT_TAB_GROUPS.map((group) => ({
  ...group,
  tabs: group.tabs.filter((tab) => tab !== "secrets"),
}));

export function environmentTabGroups(showSecrets: boolean): ReadonlyArray<EnvironmentTabGroup> {
  return showSecrets ? ALL_ENVIRONMENT_TAB_GROUPS : ENVIRONMENT_TAB_GROUPS_WITHOUT_SECRETS;
}
