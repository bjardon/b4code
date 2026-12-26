import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as BoatWork from "../boat/BoatWork.ts";
import * as ServerConfig from "../config.ts";
import * as HubAlarms from "./HubAlarms.ts";
import * as HubAttachment from "./HubAttachment.ts";
import { readHubConfig } from "./HubConfig.ts";
import * as HubLinkKeeper from "./HubLinkKeeper.ts";
import * as HubMachines from "./HubMachines.ts";
import * as HubNodes from "./HubNodes.ts";
import * as HubProxy from "./HubProxy.ts";
import * as HubSettings from "./HubSettings.ts";
import * as HubStore from "./HubStore.ts";
import * as HubUpstream from "./HubUpstream.ts";
import * as HubWorkspace from "./HubWorkspace.ts";

const layerStore = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const file = (yield* Path.Path).join(stateDir, "hub.sqlite");
    // It holds other machines' transcripts. SQLite gives its side files the same mode.
    yield* (yield* FileSystem.FileSystem).writeFile(file, new Uint8Array(), {
      flag: "a",
      mode: 0o600,
    });
    return HubStore.layer(file);
  }),
);

const layerHub = HubNodes.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(HubUpstream.layer, HubSettings.layer, HubWorkspace.layer)),
  Layer.provideMerge(layerStore),
);

const layerControlPlane = Layer.unwrap(
  Effect.map(
    readHubConfig(),
    Option.match({
      onNone: () => Layer.empty,
      onSome: () =>
        Layer.mergeAll(HubLinkKeeper.layer, HubAlarms.layer).pipe(Layer.provideMerge(layerHub)),
    }),
  ),
);

/** Moves between machines on every server, and what a control plane runs beside its routes. */
export const layer = BoatWork.layer.pipe(
  Layer.provideMerge(layerControlPlane),
  Layer.provideMerge(Layer.merge(HubAttachment.layer, HubMachines.layer)),
);

/** `/hub/e/*` on a control plane, and nothing on any other server. */
export const layerRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const services = Option.all({
      nodes: yield* Effect.serviceOption(HubNodes.HubNodes),
      store: yield* Effect.serviceOption(HubStore.HubStore),
      upstream: yield* Effect.serviceOption(HubUpstream.HubUpstream),
    });
    if (Option.isNone(services)) return Layer.empty;
    const { nodes, store, upstream } = services.value;
    return HubProxy.layer.pipe(
      Layer.provide(
        Layer.succeedContext(
          Context.make(HubNodes.HubNodes, nodes).pipe(
            Context.add(HubStore.HubStore, store),
            Context.add(HubUpstream.HubUpstream, upstream),
          ),
        ),
      ),
    );
  }),
);
