import { useEffect, type ReactNode } from "react";
import { useRouter } from "@tanstack/react-router";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { isInsideKeybindingCapture } from "../../shortcuts/dispatcher";
import { useSidebar } from "../ui/sidebar";
import { EnvironmentsSidebar } from "./EnvironmentsSidebar";
import { isAppModalPage } from "./mainAppLocation";
import { sidebarTabFromShortcutEvent, useSidebarTab } from "./sidebarTab";

const MODAL_DIALOG_SELECTOR =
  '[role="dialog"]:not([data-sidebar="sidebar"]), [role="alertdialog"], [aria-modal="true"]:not([data-sidebar="sidebar"])';

export function SidebarTabs({ threads }: { readonly threads: ReactNode }) {
  const [tab, setTab] = useSidebarTab();
  const router = useRouter();
  const { isMobile, open, setOpen, openMobile, setOpenMobile } = useSidebar();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for Option/Alt+number sidebar tab switching
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const targetTab = sidebarTabFromShortcutEvent(event);
      if (targetTab === null) return;
      if (isCommandPaletteOpen() || isModelPickerOpen()) return;
      if (isInsideKeybindingCapture(event.target)) return;
      if (isAppModalPage(router.state.location.pathname)) return;
      if (isTerminalFocused()) return;
      if (event.target instanceof Element && event.target.closest(MODAL_DIALOG_SELECTOR) !== null) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;

      setTab(targetTab);
      if (isMobile) {
        if (!openMobile) setOpenMobile(true);
      } else if (!open) {
        setOpen(true);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isMobile, open, openMobile, router, setOpen, setOpenMobile, setTab]);

  return (
    <>
      {/* Threads stays mounted so its scroll, search, and shelves survive a tab switch. */}
      <div className={tab === "threads" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>{threads}</div>
      {tab === "environments" ? <EnvironmentsSidebar /> : null}
    </>
  );
}
