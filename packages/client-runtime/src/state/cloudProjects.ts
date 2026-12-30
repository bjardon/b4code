import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CLOUD_PROJECTS_WS_METHODS } from "@t3tools/contracts/cloudProjects";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { FleetHubsState } from "../hub/fleetHubs.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * Picks the environment that owns Cloud Projects operations: the active Control Plane hub by
 * default so threads stay unified across devices with one OAuth sign-in, falling back to the
 * primary/connected environment when running without a Control Plane.
 */
export function resolveCloudProjectsAnchorEnvironmentId(input: {
  readonly hubs: FleetHubsState;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly primaryEnvironmentId: EnvironmentId | null;
}): EnvironmentId | null {
  for (const [hubEnvironmentId, hub] of input.hubs) {
    if (hub.connected) return hubEnvironmentId;
  }
  for (const [hubEnvironmentId] of input.hubs) {
    return hubEnvironmentId;
  }
  if (
    input.primaryEnvironmentId !== null &&
    input.connectedEnvironmentIds.includes(input.primaryEnvironmentId)
  ) {
    return input.primaryEnvironmentId;
  }
  return input.connectedEnvironmentIds[0] ?? input.primaryEnvironmentId;
}

export function createCloudProjectsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "cloud-projects:status",
    tag: CLOUD_PROJECTS_WS_METHODS.status,
    staleTimeMs: 5_000,
    refreshIntervalMs: 60_000,
  });

  const detail = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "cloud-projects:detail",
    tag: CLOUD_PROJECTS_WS_METHODS.get,
    staleTimeMs: 5_000,
  });

  return {
    status,
    detail,
    configure: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:configure",
      tag: CLOUD_PROJECTS_WS_METHODS.configure,
    }),
    authStart: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:auth-start",
      tag: CLOUD_PROJECTS_WS_METHODS.authStart,
    }),
    authComplete: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:auth-complete",
      tag: CLOUD_PROJECTS_WS_METHODS.authComplete,
    }),
    authSignOut: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:auth-sign-out",
      tag: CLOUD_PROJECTS_WS_METHODS.authSignOut,
    }),
    sync: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:sync",
      tag: CLOUD_PROJECTS_WS_METHODS.sync,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:create",
      tag: CLOUD_PROJECTS_WS_METHODS.create,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:update",
      tag: CLOUD_PROJECTS_WS_METHODS.update,
    }),
    deleteProject: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:delete",
      tag: CLOUD_PROJECTS_WS_METHODS.delete,
    }),
    upsertPointer: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:upsert-pointer",
      tag: CLOUD_PROJECTS_WS_METHODS.upsertPointer,
    }),
    removePointer: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:remove-pointer",
      tag: CLOUD_PROJECTS_WS_METHODS.removePointer,
    }),
    getSkill: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:get-skill",
      tag: CLOUD_PROJECTS_WS_METHODS.getSkill,
    }),
    upsertSkill: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:upsert-skill",
      tag: CLOUD_PROJECTS_WS_METHODS.upsertSkill,
    }),
    removeSkill: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:remove-skill",
      tag: CLOUD_PROJECTS_WS_METHODS.removeSkill,
    }),
    share: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:share",
      tag: CLOUD_PROJECTS_WS_METHODS.share,
    }),
    unshare: createEnvironmentRpcCommand(runtime, {
      label: "cloud-projects:unshare",
      tag: CLOUD_PROJECTS_WS_METHODS.unshare,
    }),
  };
}
