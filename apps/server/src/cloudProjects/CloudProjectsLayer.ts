import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as AtlasAuth from "./AtlasAuth.ts";
import * as AtlasHttp from "./AtlasHttp.ts";
import * as AtlasMcpClient from "./AtlasMcpClient.ts";
import * as CloudProjectRuntime from "./CloudProjectRuntime.ts";
import * as CloudProjectService from "./CloudProjectService.ts";
import * as CloudProjectStore from "./CloudProjectStore.ts";

const layerStore = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const file = (yield* Path.Path).join(stateDir, "cloud-projects.sqlite");
    yield* (yield* FileSystem.FileSystem).writeFile(file, new Uint8Array(), {
      flag: "a",
      mode: 0o600,
    });
    return CloudProjectStore.layer(file);
  }),
);

/** Low-level Cloud Projects store, OAuth, MCP client, and run-context runtime. */
export const layerBase = CloudProjectRuntime.layer.pipe(
  Layer.provideMerge(AtlasMcpClient.layer),
  Layer.provideMerge(AtlasAuth.layer),
  Layer.provideMerge(layerStore),
);

/** High-level Cloud Projects sync & CRUD service (depends on ProjectService). */
export const layerService = CloudProjectService.layer.pipe(Layer.provide(IdAllocator.layer));

/** OAuth callback and CIMD metadata HTTP routes. */
export const layerRoutes = AtlasHttp.layer;
