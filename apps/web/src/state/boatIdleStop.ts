import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOAT_SANDBOX_WS_METHODS } from "@t3tools/contracts/boatSandbox";
import * as Effect from "effect/Effect";
import { getMessages, msg } from "gt-react";
import { create } from "zustand";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatSandboxEnvironment, readPoweredSandbox } from "./boatSandboxes";

/** Asked of the sandbox's own server, which stops itself after this many idle minutes. */
const idleStop = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:boat-sandboxes:idle-stop",
  tag: BOAT_SANDBOX_WS_METHODS.idleStop,
  staleTimeMs: 60_000,
});

const refreshSandboxStatus = (environmentId: EnvironmentId) =>
  Effect.sync(() => {
    const sandbox = readPoweredSandbox(environmentId);
    if (sandbox === null) return;
    appAtomRegistry.refresh(
      boatSandboxEnvironment.list({
        environmentId: sandbox.controllerEnvironmentId,
        input: {},
      }),
    );
  });

export const boatIdleStop = {
  idleStop,
  setIdleStop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:boat-sandboxes:set-idle-stop",
    tag: BOAT_SANDBOX_WS_METHODS.setIdleStop,
    onSuccess: ({ environmentId }) =>
      Effect.sync(() => appAtomRegistry.refresh(idleStop({ environmentId, input: {} }))),
  }),
  extendSleep: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:boat-sandboxes:extend-sleep",
    tag: BOAT_SANDBOX_WS_METHODS.extendSleep,
    onSuccess: ({ environmentId }) => refreshSandboxStatus(environmentId),
  }),
};

/** Sleep extensions in flight, by sandbox environment, so every surface disables together. */
export const useSandboxExtends = create<{ readonly extending: ReadonlySet<EnvironmentId> }>(() => ({
  extending: new Set(),
}));

function setExtending(environmentId: EnvironmentId, extending: boolean) {
  useSandboxExtends.setState(({ extending: current }) => {
    const next = new Set(current);
    if (extending) next.add(environmentId);
    else next.delete(environmentId);
    return { extending: next };
  });
}

/** Extends a running sandbox's sleep deadline by `minutes`. Resolves to the error message, or null. */
export async function extendSandboxSleep(
  environmentId: EnvironmentId,
  minutes: number,
): Promise<string | null> {
  setExtending(environmentId, true);
  const result = await runAtomCommand(appAtomRegistry, boatIdleStop.extendSleep, {
    environmentId,
    input: { minutes },
  }).finally(() => setExtending(environmentId, false));
  if (result._tag === "Failure") {
    const m = await getMessages();
    return (
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
      m(msg("Could not extend the sandbox sleep time."))
    );
  }
  return null;
}
