import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

/** How the hub runs git on a machine that is not a boat sandbox, to move work to or from it. */
export const HubMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.optionalKey(Schema.String),
  /** An SSH destination that connects without a prompt, such as `me@laptop`. */
  ssh: Schema.String,
  /** Where moved threads get their worktrees; `~/.b4-code/worktrees` when absent. */
  worktreesDir: Schema.optionalKey(Schema.String),
});
export type HubMachine = typeof HubMachine.Type;

const HubConfigFile = Schema.Struct({
  enabled: Schema.Boolean,
  machines: Schema.optionalKey(Schema.Array(HubMachine)),
});
export type HubConfigFile = typeof HubConfigFile.Type;

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(HubConfigFile));

/** `<home>/hub.json`, written by `node fork/b4.ts hub on`. None when this server is no hub. */
export const readHubConfig = Effect.fn("hub.readConfig")(
  function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const file = path.join(baseDir, "hub.json");
    if (!(yield* fileSystem.exists(file))) return Option.none<HubConfigFile>();
    const config = yield* decode(yield* fileSystem.readFileString(file));
    return config.enabled ? Option.some(config) : Option.none<HubConfigFile>();
  },
  // A damaged file must not stop the server from starting.
  Effect.catchCause((cause) =>
    Effect.logWarning("hub.json could not be read; this server is not a hub", { cause }).pipe(
      Effect.as(Option.none<HubConfigFile>()),
    ),
  ),
);
