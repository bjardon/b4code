import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import {
  createCloudProjectsAtoms,
  resolveCloudProjectsAnchorEnvironmentId,
} from "@t3tools/client-runtime/state/cloud-projects";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CloudProjectDetail, CloudProjectsStatus } from "@t3tools/contracts/cloudProjects";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { fleetHubs } from "./fleetHubs";
import { environmentPresentations } from "./presentation";

export const cloudProjectsEnvironment = createCloudProjectsAtoms(connectionAtomRuntime);

/**
 * The default environment that hosts Cloud Projects: the connected Control Plane hub when present,
 * otherwise the primary/first connected environment (e.g. standalone local dev).
 */
const cloudProjectsAnchorEnvironmentIdAtom = Atom.make((get): EnvironmentId | null => {
  const hubs = get(fleetHubs.hubsAtom);
  const presentations = get(environmentPresentations.presentationsAtom);
  const connectedEnvironmentIds: Array<EnvironmentId> = [];
  let primaryEnvironmentId: EnvironmentId | null = null;
  for (const [environmentId, presentation] of presentations) {
    if (presentation.entry.target._tag === "PrimaryConnectionTarget")
      primaryEnvironmentId = environmentId;
    if (presentation.connection.phase === "connected") {
      connectedEnvironmentIds.push(environmentId);
    }
  }
  return resolveCloudProjectsAnchorEnvironmentId({
    hubs,
    connectedEnvironmentIds,
    primaryEnvironmentId,
  });
}).pipe(Atom.withLabel("cloud-projects:anchor-environment"));

const EMPTY_STATUS_ATOM = Atom.make<AsyncResult.AsyncResult<CloudProjectsStatus, unknown>>(
  AsyncResult.initial(),
);
const EMPTY_DETAIL_ATOM = Atom.make<AsyncResult.AsyncResult<CloudProjectDetail, unknown>>(
  AsyncResult.initial(),
);

export function useCloudProjectsAnchorEnvironmentId(): EnvironmentId | null {
  return useAtomValue(cloudProjectsAnchorEnvironmentIdAtom);
}

export function useCloudProjectsStatus(environmentId: EnvironmentId | null) {
  const atom =
    environmentId === null
      ? EMPTY_STATUS_ATOM
      : cloudProjectsEnvironment.status({ environmentId, input: {} });
  return useAtomValue(atom);
}

export function useCloudProjectDetail(
  environmentId: EnvironmentId | null,
  cloudProjectId: string | null,
) {
  const atom =
    environmentId === null || cloudProjectId === null
      ? EMPTY_DETAIL_ATOM
      : cloudProjectsEnvironment.detail({
          environmentId,
          input: { cloudProjectId },
        });
  return useAtomValue(atom);
}

export function refreshCloudProjectsStatus(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(cloudProjectsEnvironment.status({ environmentId, input: {} }));
}

export function refreshCloudProjectDetail(
  environmentId: EnvironmentId,
  cloudProjectId: string,
): void {
  appAtomRegistry.refresh(
    cloudProjectsEnvironment.detail({ environmentId, input: { cloudProjectId } }),
  );
}

export function readLatestCloudProject(environmentId: EnvironmentId, cloudProjectId: string) {
  return executeAtomQuery(
    appAtomRegistry,
    cloudProjectsEnvironment.detail({
      environmentId,
      input: { cloudProjectId, forceRefresh: true },
    }),
    { refresh: true, reportFailure: false },
  );
}
