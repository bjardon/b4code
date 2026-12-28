import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { isMacPlatform } from "../../lib/utils";

/** Ordered sidebar tabs; position determines the Option/Alt+number shortcut (1-indexed). */
export const SIDEBAR_TABS = ["threads", "environments"] as const;
const SidebarTab = Schema.Literals(SIDEBAR_TABS);
export type SidebarTab = typeof SidebarTab.Type;

const SIDEBAR_TAB_STORAGE_KEY = "b4code:sidebar-tab";

/** Which list the main sidebar shows. Switching it never changes the page beside it. */
export function useSidebarTab() {
  return useLocalStorage(SIDEBAR_TAB_STORAGE_KEY, "threads" as SidebarTab, SidebarTab);
}

export function sidebarTabShortcutLabel(tab: SidebarTab, platform = navigator.platform): string {
  const digit = SIDEBAR_TABS.indexOf(tab) + 1;
  return isMacPlatform(platform) ? `\u2325${digit}` : `Alt+${digit}`;
}

export interface SidebarTabShortcutEventLike {
  readonly altKey: boolean;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly defaultPrevented: boolean;
  readonly isComposing: boolean;
  readonly key: string;
  readonly keyCode: number;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly getModifierState?: (key: string) => boolean;
}

export function sidebarTabFromShortcutEvent(event: SidebarTabShortcutEventLike): SidebarTab | null {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return null;
  if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return null;
  if (event.getModifierState?.("AltGraph")) return null;
  // On macOS, Option+number produces a symbol in event.key (e.g. "¡", "™"), so prefer event.code.
  const digit =
    event.code.match(/^Digit([1-9])$/)?.[1] ?? (/^[1-9]$/.test(event.key) ? event.key : null);
  if (digit === null) return null;
  return SIDEBAR_TABS[Number(digit) - 1] ?? null;
}
