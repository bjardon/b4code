import { describe, expect, it } from "vite-plus/test";

import {
  SIDEBAR_TABS,
  sidebarTabFromShortcutEvent,
  sidebarTabShortcutLabel,
  type SidebarTabShortcutEventLike,
} from "./sidebarTab";

function makeEvent(
  overrides: Partial<SidebarTabShortcutEventLike> = {},
): SidebarTabShortcutEventLike {
  return {
    altKey: true,
    code: "Digit1",
    ctrlKey: false,
    defaultPrevented: false,
    isComposing: false,
    key: "1",
    keyCode: 49,
    metaKey: false,
    shiftKey: false,
    ...overrides,
  };
}

describe("sidebarTab shortcuts", () => {
  it("maps Option/Alt+1..N to SIDEBAR_TABS even when macOS produces Option symbols in event.key", () => {
    const macOptionSymbols = ["¡", "™", "£", "¢", "∞", "§", "¶", "•", "ª"];
    for (const [index, tab] of SIDEBAR_TABS.entries()) {
      const digit = index + 1;
      expect(
        sidebarTabFromShortcutEvent(
          makeEvent({ code: `Digit${digit}`, key: macOptionSymbols[index]! }),
        ),
      ).toBe(tab);
    }
  });

  it("ignores out-of-range digits, extra modifiers, AltGraph, and IME composition", () => {
    expect(
      sidebarTabFromShortcutEvent(
        makeEvent({
          code: `Digit${SIDEBAR_TABS.length + 1}`,
          key: String(SIDEBAR_TABS.length + 1),
        }),
      ),
    ).toBeNull();
    expect(sidebarTabFromShortcutEvent(makeEvent({ altKey: false }))).toBeNull();
    expect(sidebarTabFromShortcutEvent(makeEvent({ metaKey: true }))).toBeNull();
    expect(sidebarTabFromShortcutEvent(makeEvent({ ctrlKey: true }))).toBeNull();
    expect(sidebarTabFromShortcutEvent(makeEvent({ shiftKey: true }))).toBeNull();
    expect(
      sidebarTabFromShortcutEvent(makeEvent({ getModifierState: (key) => key === "AltGraph" })),
    ).toBeNull();
    expect(sidebarTabFromShortcutEvent(makeEvent({ isComposing: true }))).toBeNull();
  });

  it("formats platform shortcut labels from tab order", () => {
    expect(sidebarTabShortcutLabel("threads", "MacIntel")).toBe("⌥1");
    expect(sidebarTabShortcutLabel("environments", "MacIntel")).toBe("⌥2");
    expect(sidebarTabShortcutLabel("threads", "Linux x86_64")).toBe("Alt+1");
    expect(sidebarTabShortcutLabel("environments", "Linux x86_64")).toBe("Alt+2");
  });
});
