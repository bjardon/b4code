import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { BOAT_SANDBOX_WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

/** Asked of the sandbox's own server, which stops itself after this many idle minutes. */
const idleStop = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:boat-sandboxes:idle-stop",
  tag: BOAT_SANDBOX_WS_METHODS.idleStop,
  staleTimeMs: 60_000,
});

export const boatIdleStop = {
  idleStop,
  setIdleStop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:boat-sandboxes:set-idle-stop",
    tag: BOAT_SANDBOX_WS_METHODS.setIdleStop,
    onSuccess: ({ environmentId }) =>
      Effect.sync(() => appAtomRegistry.refresh(idleStop({ environmentId, input: {} }))),
  }),
};
