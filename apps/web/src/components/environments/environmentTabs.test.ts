import { describe, expect, it } from "vite-plus/test";

import { SETTINGS_DEVICE_ONLY_PATHS } from "../settings/SettingsScopeSentence";
import { SETTINGS_SECTION_LABELS, type SettingsPath } from "../settings/settingsSearch";
import {
  ENVIRONMENT_TAB_SETTINGS_PATH,
  ENVIRONMENT_TABS,
  environmentTabGroups,
} from "./environmentTabs";

describe("environmentTabs parity with Settings modal", () => {
  it("covers every environment-scoped Settings path and excludes device-only paths", () => {
    const expectedPaths = (Object.keys(SETTINGS_SECTION_LABELS) as SettingsPath[])
      .filter((path) => path === "/settings/access" || !SETTINGS_DEVICE_ONLY_PATHS.has(path))
      .toSorted();

    const actualPaths = Object.values(ENVIRONMENT_TAB_SETTINGS_PATH).toSorted();
    expect(actualPaths).toEqual(expectedPaths);
  });

  it("lists every tab once across groups and hides secrets unless enabled", () => {
    const withSecrets = environmentTabGroups(true).flatMap((group) => group.tabs);
    expect(withSecrets).toEqual([...ENVIRONMENT_TABS]);

    const withoutSecrets = environmentTabGroups(false).flatMap((group) => group.tabs);
    expect(withoutSecrets).toEqual(ENVIRONMENT_TABS.filter((tab) => tab !== "secrets"));
  });
});
