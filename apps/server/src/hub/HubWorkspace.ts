import {
  HUB_WORKSPACE_VALUE_MAX_BYTES,
  HubError,
  type HubPutWorkspaceInput,
  type HubWorkspaceEntry,
} from "@t3tools/contracts/hub";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";

import * as HubStore from "./HubStore.ts";
import { canonicalJson } from "./HubWire.ts";

/** Client preferences every client of the hub shares. The last write to a key wins. */
export class HubWorkspace extends Context.Service<
  HubWorkspace,
  {
    readonly entries: Effect.Effect<ReadonlyArray<HubWorkspaceEntry>>;
    readonly put: (
      entries: HubPutWorkspaceInput["entries"],
    ) => Effect.Effect<ReadonlyArray<HubWorkspaceEntry>, HubError>;
    readonly changes: Effect.Effect<
      PubSub.Subscription<ReadonlyArray<HubWorkspaceEntry>>,
      never,
      Scope.Scope
    >;
  }
>()("t3/hub/HubWorkspace") {}

const make = Effect.gen(function* () {
  const store = yield* HubStore.HubStore;
  const pubsub = yield* PubSub.unbounded<ReadonlyArray<HubWorkspaceEntry>>();
  return HubWorkspace.of({
    entries: store.workspace,
    put: Effect.fn("HubWorkspace.put")(function* (entries) {
      for (const { key, value } of entries) {
        const bytes = Buffer.byteLength(canonicalJson(value));
        if (bytes > HUB_WORKSPACE_VALUE_MAX_BYTES) {
          return yield* new HubError({ message: `${key} is too large to share.` });
        }
      }
      const saved = yield* store
        .putWorkspace(entries)
        .pipe(Effect.mapError((error) => new HubError({ message: error.message })));
      if (saved.length > 0) yield* PubSub.publish(pubsub, saved);
      return saved;
    }),
    changes: PubSub.subscribe(pubsub),
  });
});

export const layer = Layer.effect(HubWorkspace, make);
