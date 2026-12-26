import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Settings from "../serverSettings.ts";
import { MIRROR_KEYS } from "./HubMirror.ts";
import * as HubStore from "./HubStore.ts";
import { canonicalJson } from "./HubWire.ts";

/**
 * Preferences of the person, not of a machine. A setting that names a path, a credential, a
 * project, or a machine never belongs here. `deleteOldToolCalls` stays out as well: syncing it
 * would delete history on machines where nobody turned it on.
 */
export const SHARED_SETTINGS = [
  "favorites",
  "providerModelPreferences",
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "defaultRuntimeMode",
  "responseStreamingMode",
  "agentFeedback",
  "snoozePresets",
  "snoozeLimitedThreads",
  "autoResumeLimitedThreads",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "guestSharingEnabled",
  "threadGroupsEnabled",
  "workflowsEnabled",
  "promptSuggestionsEnabled",
  "backgroundCompactionEnabled",
  "reviewGuidesEnabled",
  "reviewGuideInstructions",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "sourceControlWritingStyle",
  "removeAgentCreditsOnMerge",
  "pullRequestMergeMethod",
] as const satisfies ReadonlyArray<keyof ServerSettings & keyof ServerSettingsPatch>;

type SharedValues = Readonly<Record<string, unknown>>;

const encodeSettings = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
const decodePatch = Schema.decodeUnknownEffect(Schema.toCodecJson(ServerSettingsPatch));

/** The shared settings `source` holds. One it lacks, because it is older, is left out. */
const pickShared = (source: unknown): SharedValues => {
  if (!Predicate.isObject(source)) return {};
  const entries = new Map<string, unknown>(Object.entries(source));
  return Object.fromEntries(
    SHARED_SETTINGS.filter((key) => entries.get(key) !== undefined).map((key) => [
      key,
      entries.get(key),
    ]),
  );
};

const DEFAULTS = pickShared(encodeSettings(DEFAULT_SERVER_SETTINGS));

/**
 * What each side must change to agree. `base` is what both held after the last sync: an edit made
 * on the machine alone comes back to the hub, and otherwise the hub's value wins. Before the first
 * sync the defaults stand in for it, so a new hub adopts what was set up before it existed.
 */
export function mergeShared(
  hub: SharedValues,
  node: SharedValues,
  base: SharedValues = DEFAULTS,
): { readonly toHub: SharedValues; readonly toNode: SharedValues; readonly agreed: SharedValues } {
  const toHub: Record<string, unknown> = {};
  const toNode: Record<string, unknown> = {};
  const agreed: Record<string, unknown> = {};
  for (const key of SHARED_SETTINGS) {
    if (!Object.hasOwn(node, key) || !Object.hasOwn(hub, key)) continue;
    const [hubJson, nodeJson, baseJson] = [hub[key], node[key], base[key]].map(canonicalJson);
    agreed[key] = hub[key];
    if (hubJson === nodeJson) continue;
    if (hubJson === baseJson) {
      toHub[key] = node[key];
      agreed[key] = node[key];
    } else {
      toNode[key] = hub[key];
    }
  }
  // Null means these were never migrated, which a patch cannot say.
  for (const key of ["favorites", "providerModelPreferences"]) {
    for (const patch of [toHub, toNode]) if (patch[key] === null) delete patch[key];
  }
  return { toHub, toNode, agreed };
}

export class HubSettings extends Context.Service<
  HubSettings,
  {
    /** Brings a machine's settings, as it sent them, and the hub's into agreement. */
    readonly sync: (
      environmentId: EnvironmentId,
      nodeSettings: unknown,
      push: (patch: SharedValues) => Effect.Effect<boolean>,
    ) => Effect.Effect<void>;
    /** Emits after a shared setting changed here. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/hub/HubSettings") {}

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const store = yield* HubStore.HubStore;
  const lock = yield* Semaphore.make(1);

  const sync: HubSettings["Service"]["sync"] = Effect.fn("HubSettings.sync")(
    function* (environmentId, nodeSettings, push) {
      const node = pickShared(nodeSettings);
      const hub = pickShared(encodeSettings(yield* settings.getSettings));
      const saved = yield* store.read(environmentId, MIRROR_KEYS.settingsBase);
      const base = Option.isSome(saved) ? pickShared(saved.value.value) : undefined;
      const { toHub, toNode, agreed } = mergeShared(hub, node, base);
      if (Object.keys(toHub).length > 0) {
        yield* settings.updateSettings(yield* decodePatch(toHub));
      }
      if (Object.keys(toNode).length > 0 && !(yield* push(toNode))) return;
      yield* store.saveRead(environmentId, MIRROR_KEYS.settingsBase, agreed);
    },
    (effect, environmentId) =>
      lock
        .withPermit(effect)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Shared settings did not sync", { environmentId, cause }),
          ),
        ),
  );

  return HubSettings.of({
    sync,
    changes: settings.streamChanges.pipe(
      Stream.map((next) => canonicalJson(pickShared(encodeSettings(next)))),
      Stream.changes,
      Stream.map(() => undefined),
    ),
  });
});

export const layer = Layer.effect(HubSettings, make);
