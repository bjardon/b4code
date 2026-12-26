import {
  createWorkspaceSync,
  WorkspaceBase,
  type WorkspaceSlot,
} from "@t3tools/client-runtime/hub/workspace-sync";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type ClientSettings,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
} from "@t3tools/contracts/settings";
import { mSource, msg } from "gt-react";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../appearanceFonts";
import { ISSUE_SAVED_VIEWS } from "../components/issue/issueSavedViews";
import { PULL_REQUEST_SAVED_VIEWS } from "../components/pullRequest/pullRequestSavedViews";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import {
  getLocalStorageItem,
  setLocalStorageItem,
  subscribeLocalStorageKey,
} from "../hooks/useLocalStorage";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
  subscribeClientSettings,
} from "../hooks/useSettings";
import { subscribeRenderedAppearance, THEME_STORAGE_KEY } from "../hooks/useTheme";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  subscribeToCustomThemes,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "../themePalette";
import { parsePersistedState, useUiStateStore } from "../uiStateStore";
import { fleetHubs } from "./fleetHubs";

/** What belongs to one browser or app: its hardware, permissions and local profiles. */
const DEVICE_LOCAL_SETTINGS: ReadonlySet<keyof ClientSettings> = new Set([
  "notificationMode",
  "hostRequestNotificationsEnabled",
  "inAppNotificationsEnabled",
  "notificationsOnlyWhenNeeded",
  "browserProfiles",
  "browserDefaultProfileId",
  "voiceMicrophone",
  "voiceMicrophones",
  "snapShotEnabled",
  "snapShotIncludeAccessibility",
  "snapShotShortcut",
  "snapShotPlaySound",
  "snapShotSound",
  "snapShotFlash",
  "snapShotAnimations",
  "telemetryTier",
  "telemetryTierUpdatedAt",
  // Retired copies of what servers keep now.
  "favorites",
  "providerModelPreferences",
]);

const decodeClientSettings = Schema.decodeUnknownOption(ClientSettingsSchema);

const settingsSlots = Struct.keys(ClientSettingsSchema.fields)
  .filter((key) => !DEVICE_LOCAL_SETTINGS.has(key))
  .map((key): WorkspaceSlot => ({
    key: `settings.${key}`,
    read: () => {
      const value = getClientSettings()[key];
      return Equal.equals(value, DEFAULT_CLIENT_SETTINGS[key]) ? undefined : value;
    },
    write: (value) => {
      const settings = value === null ? DEFAULT_CLIENT_SETTINGS : { [key]: value };
      const decoded = Option.getOrUndefined(decodeClientSettings(settings));
      if (decoded !== undefined) return persistClientSettingsPatch(Struct.pick(decoded, [key]));
    },
  }));

const UI_DEFAULTS = parsePersistedState({});
const UI_KEYS = [
  "projectOrder",
  "projectExpandedById",
  "sidebarExcludedEnvironmentIds",
  "pullRequestMergeMethod",
] as const;

const uiSlots = UI_KEYS.map((key): WorkspaceSlot => ({
  key: `ui.${key}`,
  read: () => {
    const value = useUiStateStore.getState()[key];
    return Equal.equals(value, UI_DEFAULTS[key]) ? undefined : value;
  },
  write: (value) =>
    useUiStateStore.setState(
      Struct.pick(parsePersistedState(value === null ? {} : { [key]: value }), [key]),
    ),
}));

const STORAGE_KEYS = [
  CUSTOM_THEMES_STORAGE_KEY,
  THEME_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  TYPOGRAPHY_ADVANCED_STORAGE_KEY,
  PULL_REQUEST_SAVED_VIEWS.storageKey,
  ISSUE_SAVED_VIEWS.storageKey,
];

const storageSlots = STORAGE_KEYS.map((key): WorkspaceSlot => ({
  key: `storage.${key}`,
  read: () => window.localStorage.getItem(key) ?? undefined,
  write: (value) => {
    if (typeof value === "string") window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
    // Every reader of these already follows writes from another tab, and this is the same news.
    window.dispatchEvent(
      new StorageEvent("storage", {
        key,
        newValue: typeof value === "string" ? value : null,
        storageArea: window.localStorage,
      }),
    );
  },
}));

const pinSlots = () =>
  [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries].map(
    ([environmentId]): WorkspaceSlot => ({
      key: `environment-pinned.${environmentId}`,
      read: () =>
        appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId)
          ?.pinned === true
          ? true
          : undefined,
      write: async (value) => {
        await runAtomCommand(appAtomRegistry, environmentCatalog.setPinned, {
          environmentId,
          pinned: value === true,
        });
      },
    }),
  );

const baseKey = (hub: string) => `b4code:workspace-sync:${hub}`;

const sync = createWorkspaceSync({
  slots: () => [...settingsSlots, ...uiSlots, ...storageSlots, ...pinSlots()],
  loadBase: (hub) => {
    try {
      return getLocalStorageItem(baseKey(hub), WorkspaceBase) ?? {};
    } catch {
      return {};
    }
  },
  saveBase: (hub, base) => setLocalStorageItem(baseKey(hub), base, WorkspaceBase),
  put: async (environmentId, entries) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      fleetHubs.putWorkspace,
      { environmentId, input: { entries } },
      { reportFailure: false },
    );
    return result._tag === "Success" ? result.value.entries : null;
  },
  tooLarge: (key) => {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: mSource(msg("One preference is too large to share")),
        description: mSource(msg`${{ name: key }} stays on this device only.`),
      }),
    );
  },
});

const LOCAL_CHANGE_DELAY_MS = 400;

/** Shares preferences, pins and layout with every client of the control plane this one uses. */
export function startFleetWorkspaceSync(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const unsubscribes: Array<() => void> = [];
  const report = (error: unknown) => console.error("[WORKSPACE_SYNC] sync failed", error);
  const localChanged = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => void sync.localChanged().catch(report), LOCAL_CHANGE_DELAY_MS);
  };
  // Settings still loading read as defaults, which would look like the user reset them.
  void ensureClientSettingsHydrated()
    .then(() => {
      if (stopped) return;
      unsubscribes.push(
        subscribeClientSettings(localChanged),
        useUiStateStore.subscribe(localChanged),
        subscribeRenderedAppearance(localChanged),
        subscribeToCustomThemes(localChanged),
        ...STORAGE_KEYS.map((key) => subscribeLocalStorageKey(key, localChanged)),
        appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, localChanged),
        appAtomRegistry.subscribe(
          fleetHubs.hubsAtom,
          (hubs) => {
            const [connected] = [...hubs].filter(([, hub]) => hub.connected);
            void sync
              .remoteChanged(
                connected === undefined
                  ? null
                  : { environmentId: connected[0], workspace: connected[1].workspace },
              )
              .catch(report);
          },
          { immediate: true },
        ),
      );
    })
    .catch(report);
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
