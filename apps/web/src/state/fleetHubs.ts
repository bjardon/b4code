import { useAtomValue } from "@effect/atom-react";
import { createFleetHubAtoms, type FleetNode } from "@t3tools/client-runtime/state/fleet-hubs";
import { isHubBaseUrl } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { usePreparedConnection } from "./session";

export const fleetHubs = createFleetHubAtoms(connectionAtomRuntime);

const NO_MESSAGES: ReadonlySet<MessageId> = new Set();

/** Whether the control plane holds this message for a machine that is away. */
export function useMessageWaits(environmentId: EnvironmentId, messageId: MessageId | null) {
  return useAtomValue(
    fleetHubs.nodesAtom,
    (nodes) =>
      messageId !== null &&
      nodes.get(environmentId)?.queue.some((action) => action.messageId === messageId) === true,
  );
}

/** Messages called off before the control plane sent them to the machine. */
export function useCancelledMessages(environmentId: EnvironmentId): ReadonlySet<MessageId> {
  return useAtomValue(
    fleetHubs.nodesAtom,
    (nodes) => nodes.get(environmentId)?.cancelled ?? NO_MESSAGES,
  );
}

/** Whether this device's connection to the environment passes through a control plane. */
export function useReachedThroughHub(environmentId: EnvironmentId | null): boolean {
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  return prepared !== null && isHubBaseUrl(prepared.httpBaseUrl);
}

/** The control plane answers, but the machine behind it is away and nothing can start it. */
export function useOfflineBehindHub(environmentId: EnvironmentId | null): boolean {
  const throughHub = useReachedThroughHub(environmentId);
  return useFleetNode(environmentId)?.node.status === "offline" && throughHub;
}

/** The machine as the control plane sees it, or null when no control plane forwards to it. */
export function useFleetNode(environmentId: EnvironmentId | null): FleetNode | null {
  return useAtomValue(fleetHubs.nodesAtom, (nodes) =>
    environmentId === null ? null : (nodes.get(environmentId) ?? null),
  );
}

export const readFleetNodes = () => appAtomRegistry.get(fleetHubs.nodesAtom);
