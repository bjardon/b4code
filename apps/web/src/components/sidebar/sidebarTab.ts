import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const SidebarTab = Schema.Literals(["threads", "environments"]);
export type SidebarTab = typeof SidebarTab.Type;

const SIDEBAR_TAB_STORAGE_KEY = "b4code:sidebar-tab";

/** Which list the main sidebar shows. Switching it never changes the page beside it. */
export function useSidebarTab() {
  return useLocalStorage(SIDEBAR_TAB_STORAGE_KEY, "threads" as SidebarTab, SidebarTab);
}
