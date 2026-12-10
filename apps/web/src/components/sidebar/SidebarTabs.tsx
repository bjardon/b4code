import type { ReactNode } from "react";

import { EnvironmentsSidebar } from "./EnvironmentsSidebar";
import { useSidebarTab } from "./sidebarTab";

export function SidebarTabs({ threads }: { readonly threads: ReactNode }) {
  const [tab] = useSidebarTab();
  return (
    <>
      {/* Threads stays mounted so its scroll, search, and shelves survive a tab switch. */}
      <div className={tab === "threads" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>{threads}</div>
      {tab === "environments" ? <EnvironmentsSidebar /> : null}
    </>
  );
}
