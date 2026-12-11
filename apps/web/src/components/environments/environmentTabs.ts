export const ENVIRONMENT_TABS = [
  "overview",
  "providers",
  "projects",
  "worktrees",
  "source-control",
  "tools",
  "threads",
  "scheduled-tasks",
  "maintenance",
] as const;
export type EnvironmentTab = (typeof ENVIRONMENT_TABS)[number];
